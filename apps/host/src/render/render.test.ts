import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MediaRecord, ToolRunner } from "../media/contracts.ts";
import { MediaService } from "../media/service.ts";
import { compileRender, type SequenceDocument } from "./compiler.ts";
import { RenderService } from "./service.ts";

function required<T>(value: T | undefined): T {
	assert.notEqual(value, undefined);
	return value as T;
}

function media(id: string, fps = 24, audioOnly = false): MediaRecord {
	return {
		id,
		projectId: "project",
		fingerprint: id.repeat(64),
		filename: "same.mov",
		path: `/originals/${id}`,
		size: 256,
		contentType: "video/quicktime",
		descriptor: {
			id,
			fingerprint: id.repeat(64),
			filename: "same.mov",
			frameRate: { numerator: fps, denominator: 1 },
			durationFrames: 10 * fps,
			hasVideo: !audioOnly,
			hasAudio: true,
			variableFrameRate: false,
			sourceTimecode: "01:00:00:00",
		},
		probe: {
			duration: 10,
			variableFrameRate: false,
			streams: audioOnly
				? [{ index: 0, kind: "audio", codec: "pcm_s16le", sampleRate: 48000 }]
				: [
						{
							index: 0,
							kind: "video",
							codec: "h264",
							width: 320,
							height: 180,
							rate: { numerator: fps, denominator: 1 },
						},
						{ index: 1, kind: "audio", codec: "aac", sampleRate: 48000 },
					],
		},
	};
}
function fixture(): { document: SequenceDocument; records: Map<string, MediaRecord> } {
	const records = new Map([media("a"), media("b", 30), media("c", 48000, true)].map((m) => [m.id, m]));
	const document: SequenceDocument = {
		version: 1,
		width: 320,
		height: 180,
		frameRate: { numerator: 24, denominator: 1 },
		sampleRate: 48000,
		startTimecode: "01:00:00:00",
		dropFrame: false,
		tracks: [
			{ id: "picture", kind: "video" },
			{ id: "dialogue", kind: "audio" },
			{ id: "music", kind: "audio" },
		],
		clips: [
			{
				id: "first-a",
				mediaId: "a",
				fingerprint: "a".repeat(64),
				streamIndex: 0,
				sourceIn: 0,
				sourceOut: 24,
				timelineStart: 0,
				duration: 24,
				trackId: "picture",
				linkedGroupId: "a1",
				gainDb: 0,
			},
			{
				id: "middle-b",
				mediaId: "b",
				fingerprint: "b".repeat(64),
				streamIndex: 0,
				sourceIn: 30,
				sourceOut: 60,
				timelineStart: 24,
				duration: 24,
				trackId: "picture",
				gainDb: 0,
			},
			{
				id: "second-a",
				mediaId: "a",
				fingerprint: "a".repeat(64),
				streamIndex: 0,
				sourceIn: 48,
				sourceOut: 72,
				timelineStart: 72,
				duration: 24,
				trackId: "picture",
				gainDb: 0,
			},
			{
				id: "dialogue-a",
				mediaId: "a",
				fingerprint: "a".repeat(64),
				streamIndex: 1,
				sourceIn: 0,
				sourceOut: 24,
				timelineStart: 0,
				duration: 24,
				trackId: "dialogue",
				linkedGroupId: "a1",
				gainDb: 0,
			},
			{
				id: "music-c",
				mediaId: "c",
				fingerprint: "c".repeat(64),
				streamIndex: 0,
				sourceIn: 0,
				sourceOut: 192000,
				timelineStart: 0,
				duration: 96,
				trackId: "music",
				gainDb: -12,
			},
		],
	};
	return { document, records };
}
test("compiler preserves A–B–A, separate audio, a picture gap and source-rate trims", () => {
	const { document, records } = fixture();
	const before = structuredClone(document);
	const plan = compileRender(document, records, "/output/cut.mp4");
	assert.deepEqual(document, before);
	assert.equal(plan.frames, 96);
	assert.equal(plan.seconds, 4);
	assert.equal(plan.sampleCount, 192000);
	assert.equal(plan.hasAudio, true);
	assert.equal(plan.args.filter((arg) => arg === "-i").length, 3);
	const graph = required(plan.args[plan.args.indexOf("-filter_complex") + 1]);
	assert.match(graph, /trim=start_frame=48:end_frame=72/);
	assert.match(graph, /trim=start_frame=30:end_frame=60/);
	assert.match(graph, /color=c=black.*trim=end_frame=24/);
	assert.match(graph, /amix=inputs=2/);
	assert.match(graph, /volume=-12dB/);
	assert.deepEqual(plan.cutFrames, [0, 23, 24, 47, 48, 71, 72, 95]);
	assert.ok(plan.args.includes("libx264"));
	assert.ok(!plan.args.includes("h264_videotoolbox"));
});
test("compiler rejects overlaps, wrong streams, VFR, changed bytes and out-of-bounds sources", () => {
	for (const change of [
		(d: SequenceDocument) => {
			required(d.clips[1]).timelineStart = 10;
		},
		(d: SequenceDocument) => {
			required(d.clips[0]).streamIndex = 1;
		},
		(d: SequenceDocument) => {
			required(d.clips[0]).fingerprint = "wrong";
		},
		(d: SequenceDocument) => {
			required(d.clips[0]).sourceOut = 1000;
		},
		(d: SequenceDocument) => {
			required(d.clips[0]).duration = 999;
		},
		(d: SequenceDocument) => {
			required(d.clips[0]).gainDb = Number.NaN;
		},
		(d: SequenceDocument) => {
			d.width = 321;
		},
	]) {
		const { document, records } = fixture();
		change(document);
		assert.throws(() => compileRender(document, records, "/out.mp4"));
	}
	const { document, records } = fixture();
	const source = records.get("a");
	assert.ok(source);
	source.descriptor.variableFrameRate = true;
	assert.throws(() => compileRender(document, records, "/out.mp4"), /constant-rate/);
});
test("compiler preserves fractional frame rates and derives duration from boundaries", () => {
	const { document, records } = fixture();
	document.frameRate = { numerator: 30000, denominator: 1001 };
	document.clips = [required(document.clips[0])];
	required(document.clips[0]).duration = 30;
	const plan = compileRender(document, records, "/out.mp4");
	assert.equal(plan.frames, 30);
	assert.equal(plan.seconds, 1.001);
	assert.equal(plan.sampleCount, 48048);
	assert.ok(plan.args.includes("30000/1001"));
});
test("paths remain argv values, never filter graph or shell source", () => {
	const { document, records } = fixture();
	const source = records.get("a");
	assert.ok(source);
	source.path = "/originals/quote';touch /tmp/pwn;$(echo bad).mov";
	const plan = compileRender(document, records, "/out.mp4");
	assert.ok(plan.args.includes(source.path));
	assert.ok(!required(plan.args[plan.args.indexOf("-filter_complex") + 1]).includes("touch"));
});

async function runtime() {
	const root = await mkdtemp(join(tmpdir(), "kinema-render-test-"));
	const originals = join(root, "store", "originals");
	await mkdir(originals, { recursive: true });
	const { document, records } = fixture();
	for (const record of records.values()) {
		const bytes = Buffer.alloc(record.size, record.id.charCodeAt(0));
		record.fingerprint = createHash("sha256").update(bytes).digest("hex");
		record.descriptor.fingerprint = record.fingerprint;
		record.path = join(originals, record.fingerprint);
		await writeFile(record.path, bytes);
		for (const clip of document.clips) if (clip.mediaId === record.id) clip.fingerprint = record.fingerprint;
	}
	let encodes = 0;
	let failDecode = false;
	let badFrames = false;
	let permission = true;
	const run: ToolRunner = async (tool, args, options) => {
		options?.signal?.throwIfAborted();
		if (tool === "ffprobe") {
			if (args.includes("-count_frames"))
				return JSON.stringify({ streams: [{ nb_read_frames: badFrames ? "95" : "96" }] });
			return JSON.stringify({
				format: { duration: "4" },
				streams: [
					{
						index: 0,
						codec_type: "video",
						codec_name: "h264",
						width: 320,
						height: 180,
						avg_frame_rate: "24/1",
						r_frame_rate: "24/1",
						start_time: "0",
					},
					{
						index: 1,
						codec_type: "audio",
						codec_name: "aac",
						sample_rate: "48000",
						duration: "4",
						start_time: "0",
					},
				],
			});
		}
		if (args.includes("-filter_complex")) {
			encodes++;
			const output = args.at(-1);
			assert.ok(output);
			await writeFile(output, Buffer.from("mock encoded output"));
			options?.onProgress?.(2);
			return "";
		}
		if (failDecode) throw new Error("decode failed");
		if (args.includes("framemd5"))
			return Array.from({ length: 8 }, (_, i) => `0, ${i}, ${i}, 1, 1, ${"a".repeat(32)}`).join("\n");
		return "";
	};
	const mediaService = new MediaService({
		root: join(root, "store"),
		importRoots: [],
		run,
		authorize: async () => {
			if (!permission) throw new Error("revoked");
		},
		repository: {
			async get(project, id) {
				const record = records.get(id);
				return project === "project" ? (record ?? null) : null;
			},
			async put(record) {
				records.set(record.id, record);
				return record;
			},
			async relink() {},
			async createUpload() {},
			async withUpload() {
				throw new Error("unused");
			},
			async transcript() {
				return null;
			},
		},
	});
	const renderer = new RenderService({
		root: join(root, "renders"),
		media: mediaService,
		validate: () => {},
		writeOtio: (doc, _media, references) =>
			JSON.stringify({ OTIO_SCHEMA: "Timeline.1", metadata: { document: doc, references } }),
	});
	const input = { projectId: "project", revisionId: "revision", document };
	return {
		root,
		renderer,
		mediaService,
		input,
		records,
		encodes: () => encodes,
		failDecode: () => {
			failDecode = true;
		},
		badFrames: () => {
			badFrames = true;
		},
		revoke: () => {
			permission = false;
		},
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}
test("render validates then atomically publishes, retries reuse artifact", async () => {
	const env = await runtime();
	try {
		const progress: number[] = [];
		const artifact = await env.renderer.render({}, env.input, {
			onProgress: (value) => progress.push(value),
		});
		assert.equal(artifact.validation.decoded, true);
		assert.equal(artifact.validation.frames, 96);
		assert.equal(progress.at(-1), 1);
		assert.equal((await env.renderer.render({}, env.input)).path, artifact.path);
		assert.equal(env.encodes(), 1);
		env.revoke();
		await assert.rejects(env.renderer.render({}, env.input), /revoked/);
	} finally {
		await env.cleanup();
	}
});
test("failed decode or frame count does not publish and removes temporary output", async () => {
	for (const failure of ["decode", "frames"]) {
		const env = await runtime();
		try {
			if (failure === "decode") env.failDecode();
			else env.badFrames();
			await assert.rejects(env.renderer.render({}, env.input));
			assert.deepEqual(await readdir(join(env.root, "renders", "project", "revision")), []);
		} finally {
			await env.cleanup();
		}
	}
});
test("cancelled render never starts or publishes", async () => {
	const env = await runtime();
	try {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(env.renderer.render({}, env.input, { signal: controller.signal }));
		assert.equal(env.encodes(), 0);
	} finally {
		await env.cleanup();
	}
});
test("portable export copies each full original once with collision-safe paths and manifest", async () => {
	const env = await runtime();
	try {
		assert.deepEqual(await env.renderer.estimatePortable({}, env.input), {
			bytes: 768,
			originals: 3,
			includesUnusedFootage: true,
		});
		const artifact = await env.renderer.exportTimeline({}, env.input, { portable: true });
		const directory = join(env.root, "renders", "project", "revision", "portable");
		const files = await readdir(join(directory, "media"));
		assert.equal(files.length, 3);
		assert.equal(new Set(files).size, 3);
		const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
		assert.equal(manifest.media.length, 3);
		assert.ok(manifest.media.every((entry: { originalName: string }) => entry.originalName === "same.mov"));
		assert.ok(!JSON.stringify(manifest).includes(env.root));
		const timeline = JSON.parse(await readFile(artifact.path, "utf8"));
		assert.equal(timeline.metadata.document.clips.length, 5);
		assert.equal((await env.renderer.exportTimeline({}, env.input, { portable: true })).path, artifact.path);
		await chmod(join(directory, "media", required(files[0])), 0o600);
		await writeFile(join(directory, "media", required(files[0])), "changed");
		await assert.rejects(
			env.renderer.exportTimeline({}, env.input, { portable: true }),
			/Packaged original changed/,
		);
	} finally {
		await env.cleanup();
	}
});
test("timeline-only export does not copy source bytes and never exposes host paths", async () => {
	const env = await runtime();
	try {
		const artifact = await env.renderer.exportTimeline({}, env.input, { portable: false });
		const directory = join(env.root, "renders", "project", "revision", "otio");
		assert.deepEqual(await readdir(join(directory, "media")), []);
		assert.ok(!(await readFile(artifact.path, "utf8")).includes(env.root));
	} finally {
		await env.cleanup();
	}
});

test("portable exports include complete indexed originals and reject escapes or changed bytes", async () => {
	for (const scenario of ["approved", "outside", "symlink", "changed"] as const) {
		const env = await runtime();
		try {
			const approved = join(env.root, "approved");
			await mkdir(approved);
			const original = required(env.records.get("a"));
			const fullBytes = await readFile(original.path);
			const candidate = join(approved, "indexed.mov");
			const outside = join(env.root, "outside.mov");
			await writeFile(outside, fullBytes);
			if (scenario === "symlink") await symlink(outside, candidate);
			else await writeFile(candidate, fullBytes);
			original.path = scenario === "outside" ? outside : candidate;
			env.mediaService.options.importRoots = [approved];
			const resolve = env.mediaService.resolve.bind(env.mediaService);
			// Model the indexed resolver returning verified metadata; export must independently
			// constrain the reopened file and reject bytes changed after resolution.
			env.mediaService.resolve = async (context, project, id, checksum) => {
				if (id !== original.id) return resolve(context, project, id, checksum);
				await env.mediaService.options.authorize(context, project, "read");
				assert.equal(checksum, original.fingerprint);
				assert.equal(
					createHash("sha256")
						.update(await readFile(original.path))
						.digest("hex"),
					checksum,
				);
				if (scenario === "changed") await writeFile(original.path, Buffer.alloc(fullBytes.length, 0));
				return original;
			};
			if (scenario === "approved") {
				const artifact = await env.renderer.exportTimeline({}, env.input, { portable: true });
				const directory = join(env.root, "renders", "project", "revision", "portable");
				const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
					media: { mediaId: string; path: string; checksum: string }[];
				};
				const entry = required(manifest.media.find((item) => item.mediaId === original.id));
				assert.deepEqual(await readFile(join(directory, entry.path)), fullBytes);
				assert.equal(entry.checksum, original.fingerprint);
				assert.ok(!(await readFile(artifact.path, "utf8")).includes(approved));
			} else {
				await assert.rejects(
					env.renderer.exportTimeline({}, env.input, { portable: true }),
					scenario === "changed" ? /changed during packaging/ : /outside approved roots/,
				);
				assert.deepEqual(await readdir(join(env.root, "renders", "project", "revision")), []);
			}
		} finally {
			await env.cleanup();
		}
	}
});

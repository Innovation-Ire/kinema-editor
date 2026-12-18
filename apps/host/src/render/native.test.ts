import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { MediaRecord } from "../media/contracts.ts";
import { createToolRunner, FFMPEG_BASE } from "../media/process.ts";
import { MediaService } from "../media/service.ts";
import { convertBoundary, type SequenceDocument } from "./compiler.ts";
import { previewGraphics } from "./graphics.ts";
import { RenderService } from "./service.ts";

const ffmpeg = process.env.KINEMA_TEST_FFMPEG;
const ffprobe = process.env.KINEMA_TEST_FFPROBE;
test("native software render: mixed-rate A–B–gap–A with independent audio and cut validation", {
	skip: !ffmpeg || !ffprobe,
}, async () => {
	assert.ok(ffmpeg);
	assert.ok(ffprobe);
	const root = await mkdtemp(join(tmpdir(), "kinema-native-"));
	const run = createToolRunner({ ffmpeg, ffprobe });
	const records = new Map<string, MediaRecord>();
	try {
		const source = join(root, "source");
		await mkdir(source);
		for (const [name, color, rate] of [
			["a", "red", 24],
			["b", "blue", 30],
		] as const) {
			await run("ffmpeg", [
				...FFMPEG_BASE,
				"-f",
				"lavfi",
				"-i",
				`color=${color}:s=320x180:r=${rate}:d=4`,
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=48000:duration=4",
				"-c:v",
				"libx264",
				"-threads",
				"2",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				"-shortest",
				join(source, `${name}.mp4`),
			]);
		}
		await run("ffmpeg", [
			...FFMPEG_BASE,
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=880:sample_rate=48000:duration=4",
			join(source, "music.wav"),
		]);
		const media = new MediaService({
			root: join(root, "media"),
			importRoots: [source],
			run,
			authorize: async () => {},
			repository: {
				async get(project, id) {
					const record = records.get(id);
					return record?.projectId === project ? record : null;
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
		await media.initialize();
		const a = await media.importFile({}, "project", join(source, "a.mp4"), "video/mp4");
		const b = await media.importFile({}, "project", join(source, "b.mp4"), "video/mp4");
		const music = await media.importFile({}, "project", join(source, "music.wav"), "audio/wav");
		const clip = (
			id: string,
			source: MediaRecord,
			stream: number,
			start: number,
			end: number,
			timeline: number,
			duration: number,
			track: string,
		) => ({
			id,
			mediaId: source.id,
			fingerprint: source.fingerprint,
			streamIndex: stream,
			sourceIn: start,
			sourceOut: end,
			timelineStart: timeline,
			duration,
			trackId: track,
			gainDb: track === "music" ? -12 : 0,
		});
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
				clip("a1", a, 0, 0, 24, 0, 24, "picture"),
				clip("b", b, 0, 30, 60, 24, 24, "picture"),
				clip("a2", a, 0, 48, 72, 72, 24, "picture"),
				clip("dialogue", a, 1, 0, 96, 0, 96, "dialogue"),
				clip("music", music, 0, 0, 192000, 0, 96, "music"),
			],
		};
		const renderer = new RenderService({
			root: join(root, "renders"),
			media,
			validate: () => {},
			writeOtio: () => {
				throw new Error("Not an OTIO test");
			},
		});
		const progress: number[] = [];
		const artifact = await renderer.render(
			{},
			{ projectId: "project", revisionId: "revision", document },
			{ onProgress: (value) => progress.push(value) },
		);
		assert.equal(artifact.validation.frames, 96);
		assert.equal(artifact.validation.audio, true);
		assert.equal(artifact.validation.decoded, true);
		assert.equal(progress.at(-1), 1);
		assert.ok((await readFile(artifact.path)).length > 1000);
		// Inspect pixel statistics independently of the service's decode/frame-count checks.
		const stats = await run("ffmpeg", [
			"-hide_banner",
			"-v",
			"error",
			"-i",
			artifact.path,
			"-vf",
			"select='eq(n,12)+eq(n,36)+eq(n,60)+eq(n,84)',signalstats,metadata=print:file=-",
			"-an",
			"-f",
			"null",
			"-",
		]);
		const ys = [...stats.matchAll(/lavfi.signalstats.YAVG=([\d.]+)/g)].map((match) => Number(match[1]));
		assert.equal(ys.length, 4);
		const [first, second, gap, repeated] = ys;
		assert.ok(first !== undefined && second !== undefined && gap !== undefined && repeated !== undefined);
		assert.ok(first > second + 20);
		assert.ok(gap < 20);
		assert.ok(Math.abs(first - repeated) < 2);
		const graphic = await renderer.render(
			{},
			{
				projectId: "project",
				revisionId: "layered",
				document: {
					...document,
					graphics: [
						{
							startFrame: 0,
							endFrame: 24,
							motion: "drift",
							elements: [{ kind: "rect", x: 0.25, y: 0.25, width: 0.5, height: 0.5, color: "#ffffff" }],
						},
						{
							startFrame: 24,
							endFrame: 48,
							motion: "reveal",
							elements: [{ kind: "rect", x: 0, y: 0, width: 1, height: 1, color: "#ffffff" }],
						},
						{
							startFrame: 52,
							endFrame: 68,
							motion: "still",
							elements: [{ kind: "rect", x: 0, y: 0, width: 0.5, height: 1, color: "#ffffff" }],
						},
						{
							startFrame: 55,
							endFrame: 65,
							motion: "slide",
							elements: [
								{ kind: "ellipse", x: 0.65, y: 0.4, width: 0.1, height: 0.2, stroke: 0.02, color: "#ff9900" },
								{ kind: "line", x: 0.5, y: 0.1, x2: 0.9, y2: 0.9, stroke: 0.01, color: "#66ff11" },
							],
						},
						{
							startFrame: 72,
							endFrame: 96,
							motion: "orbit",
							elements: [{ kind: "rect", x: 0.8, y: 0.4, width: 0.1, height: 0.2, color: "#ffffff" }],
						},
					],
				},
			},
		);
		assert.equal(graphic.validation.frames, 96);
		assert.equal(graphic.validation.audio, true);
		const layeredStats = await run("ffmpeg", [
			"-v",
			"error",
			"-i",
			graphic.path,
			"-vf",
			"select='eq(n,0)+eq(n,23)+eq(n,24)+eq(n,30)+eq(n,47)+eq(n,51)+eq(n,52)+eq(n,60)+eq(n,67)+eq(n,68)+eq(n,72)+eq(n,95)',signalstats,metadata=print:file=-",
			"-an",
			"-f",
			"null",
			"-",
		]);
		const brightness = [...layeredStats.matchAll(/lavfi.signalstats.YAVG=([\d.]+)/g)].map((match) =>
			Number(match[1]),
		);
		assert.equal(brightness.length, 12);
		assert.ok((brightness[1] ?? 0) > (brightness[0] ?? 0) + 4, JSON.stringify(brightness));
		assert.ok(
			(brightness[2] ?? 0) < 50 &&
				(brightness[3] ?? 0) > 160 &&
				(brightness[3] ?? 0) < 200 &&
				(brightness[4] ?? 0) > 230,
			JSON.stringify(brightness),
		);
		assert.ok((brightness[10] ?? 0) > (brightness[11] ?? 0) + 2, JSON.stringify(brightness));
		assert.deepEqual(
			brightness.slice(5, 10).map((y) => y > 115 && y < 140),
			[false, true, true, true, false],
			JSON.stringify(brightness),
		);
		const graphics: SequenceDocument["graphics"] = [
			{
				startFrame: 49,
				endFrame: 55,
				motion: "still",
				elements: [],
				program: 'return [["rect", t*300,0,500,500,"#ff0000"]]',
			},
		];
		const stages: string[] = [];
		const animation = await renderer.render(
			{},
			{
				projectId: "project",
				revisionId: "animation",
				document: { ...document, graphics },
			},
			{
				async onStage(stage) {
					stages.push(stage);
				},
			},
		);
		assert.ok(stages.includes("Animating frame 1 of 6"));
		assert.deepEqual((await readdir(dirname(animation.path))).sort(), ["artifact.json", "cut.mp4"]);
		const motionStats = await run("ffmpeg", [
			"-v",
			"error",
			"-i",
			animation.path,
			"-vf",
			"select='between(n,48,55)',crop=50:48:0:0,signalstats,metadata=print:file=-",
			"-an",
			"-f",
			"null",
			"-",
		]);
		const exposure = [...motionStats.matchAll(/lavfi.signalstats.YAVG=([\d.]+)/g)].map((match) =>
			Number(match[1]),
		);
		const sharp = (await import("sharp")).default;
		const black = await sharp({ create: { width: 320, height: 180, channels: 3, background: "#000000" } })
			.png()
			.toBuffer();
		assert.equal(exposure.length, 8);
		for (const [offset, luminance] of exposure.entries()) {
			const preview = await previewGraphics(black, document, 48 + offset, graphics);
			const red = await sharp(preview)
				.resize(320, 180)
				.extract({ left: 0, top: 0, width: 50, height: 48 })
				.extractChannel(0)
				.raw()
				.toBuffer();
			const coverage = offset > 0 && offset < 7 ? 1 - (offset - 1) / 5 : 0;
			assert.ok(
				Math.abs(red.reduce((sum, value) => sum + value, 0) / red.length / 255 - coverage) < 0.05,
				`preview frame ${offset + 48}`,
			);
			assert.ok(Math.abs((luminance - 16) / 65 - coverage) < 0.05, JSON.stringify(exposure));
		}
		for (const rate of [document.frameRate, { numerator: 30000, denominator: 1001 }]) {
			const parityDocument = {
				...document,
				frameRate: rate,
				clips: document.clips.map((clip) => {
					const source = records.get(clip.mediaId);
					assert.ok(source);
					return {
						...clip,
						timelineStart: convertBoundary(clip.timelineStart, document.frameRate, rate),
						duration:
							convertBoundary(clip.sourceOut, source.descriptor.frameRate, rate) -
							convertBoundary(clip.sourceIn, source.descriptor.frameRate, rate),
					};
				}),
			};
			const start = convertBoundary(48, document.frameRate, rate) + 1;
			const end = start + 14;
			for (const motion of ["still", "fade", "rise", "slide", "drift", "reveal", "orbit"] as const) {
				const layers: NonNullable<SequenceDocument["graphics"]> = [
					{
						startFrame: start,
						endFrame: end,
						motion,
						elements: [{ kind: "rect", x: 0.25, y: 0.25, width: 0.5, height: 0.5, color: "#ffffff" }],
					},
				];
				const rendered = await renderer.render(
					{},
					{
						projectId: "project",
						revisionId: `parity-${rate.numerator}-${motion}`,
						document: { ...parityDocument, graphics: layers },
					},
				);
				const checkpoints = [start - 1, start, start + 1, start + 6, end - 1, end];
				await run("ffmpeg", [
					...FFMPEG_BASE,
					"-i",
					rendered.path,
					"-vf",
					`select='${checkpoints.map((f) => `eq(n,${f})`).join("+")}'`,
					"-vsync",
					"0",
					join(root, `${motion}-%d.png`),
				]);
				for (const [index, frame] of checkpoints.entries()) {
					const expected = await sharp(await previewGraphics(black, parityDocument, frame, layers))
						.resize(320, 180)
						.removeAlpha()
						.raw()
						.toBuffer();
					const actual = await sharp(join(root, `${motion}-${index + 1}.png`))
						.removeAlpha()
						.raw()
						.toBuffer();
					assert.equal(actual.length, expected.length);
					const error =
						actual.reduce((sum, pixel, i) => sum + Math.abs(pixel - (expected[i] ?? 0)), 0) / actual.length;
					assert.ok(error < 6, `${motion} frame ${frame}: mean pixel error ${error}`);
				}
			}
		}
		const cancelled = new AbortController();
		await assert.rejects(
			renderer.render(
				{},
				{
					projectId: "project",
					revisionId: "cancelled",
					document: { ...document, graphics },
				},
				{
					signal: cancelled.signal,
					async onStage(stage) {
						if (stage.startsWith("Animating frame")) cancelled.abort();
					},
				},
			),
			{ name: "AbortError" },
		);
		assert.deepEqual(await readdir(join(root, "renders", "project", "cancelled")), []);
		const playback = await media.playback(
			{},
			"project",
			a.id,
			new Request("http://host/play", { headers: { range: "bytes=0-31" } }),
		);
		assert.equal(playback.status, 206);
		assert.equal((await playback.arrayBuffer()).byteLength, 32);
		const thumb = await media.thumbnail({}, "project", a.id, 0.5, 320);
		assert.equal(thumb.status, 200);
		assert.ok((await thumb.arrayBuffer()).byteLength > 100);
		const sheet = await media.contactSheet({}, "project", a.id, 0, 3, 6);
		assert.equal(sheet.times.length, 6);
		assert.ok((await sheet.image.arrayBuffer()).byteLength > 100);
		const audioPlayback = await media.playback({}, "project", music.id, new Request("http://host/play"));
		assert.equal(audioPlayback.status, 200);
		await audioPlayback.arrayBuffer();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

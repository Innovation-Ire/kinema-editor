// Agent-facing media: frame/frames/storyboard URLs and transcripts, against the
// fake Mux in media-fixtures.ts. Nothing here calls real Mux or R2.
import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { jwtVerify } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cuesBetween, cuesToText, formatSrt, formatVtt, parseVtt } from "#shared/captions.ts";
import type { FramesResponse, StoryboardResponse, TranscriptResponse } from "#shared/contract.ts";
import {
	clampFrameTime,
	deleteTranscriptCache,
	frameTimes,
	parseFrameTimes,
	transcriptCacheKey,
} from "../api/agent-media.ts";
import { getDb } from "../db/client.ts";
import { transcriptSegments, videos } from "../db/schema.ts";
import { PLAYBACK_TOKEN_TTL_SECONDS, signFrameUrls } from "../mux/tokens.ts";
import { videoProvider } from "../video/select.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup, VIEWER } from "./api-helpers.ts";
import { FakeCloud, type FakeTextTrack, makeEnv, mediaApi, seedKey, withKey } from "./media-fixtures.ts";

let publicKey: CryptoKey;
let privateKeyPem: string;

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	publicKey = pair.publicKey;
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	let binary = "";
	for (const b of pkcs8) binary += String.fromCharCode(b);
	privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----\n`;
});

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	await resetTables();
});

const SPEECH_VTT = `WEBVTT

1
00:00:00.500 --> 00:00:02.000
Hello and welcome

2
00:00:02.000 --> 00:00:04.250
to the cut.
`;

type Ctx = {
	cloud: FakeCloud;
	folderId: string;
	get: (path: string) => Promise<Response>;
	api: ReturnType<typeof mediaApi>;
};

async function context(): Promise<Ctx> {
	const cloud = new FakeCloud();
	cloud.install();
	const api = mediaApi({ MUX_PRIVATE_KEY: privateKeyPem, MUX_SIGNING_KEY: "kid-agent" });
	const { team } = await setup();
	const folderId = await seedFolder(team.id, "Launch");
	return { cloud, folderId, api, get: async (path) => await api.call(`/api${path}`, { as: VIEWER }) };
}

/** A ready video backed by a ready fake asset. */
async function readyVideo(
	ctx: Ctx,
	opts: { noAudio?: boolean; textTracks?: FakeTextTrack[]; duration?: number } = {},
) {
	const n = crypto.randomUUID();
	const assetId = `asset-${n}`;
	const playbackId = `pb-${n}`;
	ctx.cloud.assets.set(assetId, {
		id: assetId,
		status: "ready",
		playbackId,
		passthrough: "",
		tier: "1080p",
		inputUrl: "",
		duration: opts.duration ?? 12.5,
		noAudio: opts.noAudio,
		textTracks: opts.textTracks,
	});
	const id = await seedVideo(ctx.folderId, {
		muxAssetId: assetId,
		muxPlaybackId: playbackId,
		durationSeconds: opts.duration ?? 12.5,
	});
	return { video: { id }, assetId, playbackId };
}

const generatedTrack = (status: FakeTextTrack["status"], vtt?: string): FakeTextTrack => ({
	id: `text-${crypto.randomUUID()}`,
	status,
	languageCode: "en",
	name: "English (generated)",
	textSource: "generated_vod",
	vtt,
});

/** A body as UTF-8 text, without workerd's warning for non-text types (application/x-subrip). */
async function bodyText(res: Response): Promise<string> {
	return new TextDecoder().decode(await res.arrayBuffer());
}

function tokenOf(url: string): string {
	const parsed = new URL(url);
	expect([...parsed.searchParams.keys()]).toEqual(["token"]);
	return parsed.searchParams.get("token") ?? "";
}

describe("frame tokens", () => {
	it("puts time and width inside a thumbnail JWT; the URL carries only the token", async () => {
		const env = makeEnv({ MUX_PRIVATE_KEY: privateKeyPem, MUX_SIGNING_KEY: "kid-agent" });
		const before = Math.floor(Date.now() / 1000);
		const [frame] = await signFrameUrls(env, "pb-1", [{ timeSeconds: 3.25, width: 640 }]);
		if (!frame) throw new Error("no frame");
		const url = new URL(frame.url);
		expect(`${url.origin}${url.pathname}`).toBe("https://image.mux.com/pb-1/thumbnail.jpg");
		const { payload, protectedHeader } = await jwtVerify(tokenOf(frame.url), publicKey, {
			audience: "t",
			subject: "pb-1",
		});
		expect(protectedHeader).toMatchObject({ alg: "RS256", kid: "kid-agent" });
		expect(payload.time).toBe(3.25);
		expect(payload.width).toBe(640);
		expect(payload.exp).toBeGreaterThanOrEqual(before + PLAYBACK_TOKEN_TTL_SECONDS);
		expect(frame.expiresAt).toBe((payload.exp ?? 0) * 1000);
		expect(frame.timeSeconds).toBe(3.25);
	});
});

describe("frame spacing", () => {
	it("spaces frames evenly at slice midpoints, never at 0 or the end", () => {
		expect(frameTimes(10, 4)).toEqual([1.25, 3.75, 6.25, 8.75]);
		expect(frameTimes(12.5, 1)).toEqual([6.25]);
		const sixty = frameTimes(7.3, 60);
		expect(sixty).toHaveLength(60);
		expect(Math.min(...sixty)).toBeGreaterThan(0);
		expect(Math.max(...sixty)).toBeLessThan(7.3);
		const gaps = sixty.slice(1).map((t, i) => t - (sixty[i] ?? 0));
		for (const gap of gaps) expect(gap).toBeCloseTo(7.3 / 60, 2);
	});

	it("clamps t to [0, duration]", () => {
		expect(clampFrameTime(-4, 12.5)).toBe(0);
		expect(clampFrameTime(99, 12.5)).toBe(12.5);
		expect(clampFrameTime(4.56789, 12.5)).toBe(4.568);
		expect(clampFrameTime(99, null)).toBe(99);
	});
});

describe("GET /videos/:id/frames", () => {
	it("returns signed frames at the given times, clamped, with the default width", async () => {
		const ctx = await context();
		const { video, playbackId } = await readyVideo(ctx);
		const res = await ctx.get(`/videos/${video.id}/frames?t=600`);
		expect(res.status).toBe(200);
		const [frame] = ((await res.json()) as FramesResponse).frames;
		expect(frame?.timeSeconds).toBe(12.5);
		const { payload } = await jwtVerify(tokenOf(frame?.url ?? ""), publicKey, {
			audience: "t",
			subject: playbackId,
		});
		expect(payload).toMatchObject({ time: 12.5, width: 1280 });
		expect(frame?.expiresAt).toBe((payload.exp ?? 0) * 1000);

		const list = (await (
			await ctx.get(`/videos/${video.id}/frames?t=1, 4.5,-2&width=320`)
		).json()) as FramesResponse;
		expect(list.frames.map((f) => f.timeSeconds)).toEqual([1, 4.5, 0]);
		for (const f of list.frames) {
			expect((await jwtVerify(tokenOf(f.url), publicKey)).payload).toMatchObject({
				time: f.timeSeconds,
				width: 320,
			});
		}
	});

	it("returns count evenly spaced frames (default 12, max 60)", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx, { duration: 30 });
		const res = await ctx.get(`/videos/${video.id}/frames?count=3&width=320`);
		expect(res.status).toBe(200);
		const { frames } = (await res.json()) as FramesResponse;
		expect(frames.map((f) => f.timeSeconds)).toEqual([5, 15, 25]);
		for (const frame of frames) {
			const { payload } = await jwtVerify(tokenOf(frame.url), publicKey, { audience: "t" });
			expect(payload).toMatchObject({ time: frame.timeSeconds, width: 320 });
		}
		const all = (await (await ctx.get(`/videos/${video.id}/frames`)).json()) as FramesResponse;
		expect(all.frames).toHaveLength(12);
	});

	it("validates t, count and width, and 409s a video that isn't ready", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx);
		const sixtyOne = Array.from({ length: 61 }, (_, i) => i).join(",");
		for (const query of [
			"count=61",
			"count=0",
			"t=abc",
			"t=1,,x",
			`t=${sixtyOne}`,
			"t=1&count=2",
			"t=1&width=1921",
			"width=0",
		]) {
			const res = await ctx.get(`/videos/${video.id}/frames?${query}`);
			expect(res.status, query).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code, query).toBe("invalid_query");
		}
		const ok = (await (await ctx.get(`/videos/${video.id}/frames?t=1&width=1920`)).json()) as FramesResponse;
		expect((await jwtVerify(tokenOf(ok.frames[0]?.url ?? ""), publicKey)).payload.width).toBe(1920);
		const processing = await seedVideo(ctx.folderId, { status: "processing" });
		expect((await ctx.get(`/videos/${processing}/frames?t=1`)).status).toBe(409);
	});

	it("parses comma lists of seconds", () => {
		expect(parseFrameTimes("1, 2.5 ,3")).toEqual([1, 2.5, 3]);
		expect(parseFrameTimes("2,2")).toEqual([2]);
		expect(() => parseFrameTimes(",")).toThrow();
	});
});

describe("GET /videos/:id/storyboard", () => {
	it("signs the storyboard image and VTT with the storyboard audience", async () => {
		const ctx = await context();
		const { video, playbackId } = await readyVideo(ctx);
		const res = await ctx.get(`/videos/${video.id}/storyboard`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as StoryboardResponse;
		expect(body.imageUrl.split("?")[0]).toBe(`https://image.mux.com/${playbackId}/storyboard.jpg`);
		expect(body.vttUrl.split("?")[0]).toBe(`https://image.mux.com/${playbackId}/storyboard.vtt`);
		const { payload } = await jwtVerify(tokenOf(body.vttUrl), publicKey, {
			audience: "s",
			subject: playbackId,
		});
		expect(body.expiresAt).toBe((payload.exp ?? 0) * 1000);
	});
});

describe("visibility and scopes", () => {
	it("404s every endpoint for a key limited to other folders, and needs media:read", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx);
		const { team } = await setup();
		const other = await seedFolder(team.id, "Elsewhere");
		const limited = await seedKey(MEMBER, ["media:read"], { folderIds: [other] });
		for (const path of ["frames?t=1", "frames", "storyboard", "transcript", "playback"]) {
			const res = await ctx.api.call(`/api/videos/${video.id}/${path}`, withKey(limited));
			expect(res.status, path).toBe(404);
		}
		const noMedia = await seedKey(MEMBER, ["videos:read"]);
		expect((await ctx.api.call(`/api/videos/${video.id}/storyboard`, withKey(noMedia))).status).toBe(403);
		const allowed = await seedKey(MEMBER, ["media:read"], { folderIds: [ctx.folderId] });
		expect((await ctx.api.call(`/api/videos/${video.id}/storyboard`, withKey(allowed))).status).toBe(200);
		expect(ctx.cloud.muxRequests).toHaveLength(0);
	});
});

describe("parseVtt", () => {
	it("parses multi-line cues, hour timestamps, ids, notes, settings and markup", () => {
		const vtt = [
			"﻿WEBVTT - generated",
			"",
			"NOTE this is a comment",
			"spanning two lines",
			"",
			"STYLE",
			"::cue { color: red }",
			"",
			"intro",
			"00:00:01.000 --> 00:00:03.500 align:start position:10%",
			"<v Narrator>First line",
			"second line &amp; more</v>",
			"",
			"01:02:03.456 --> 01:02:05.000",
			"An hour in, <c.loud>loudly</c> &lt;3",
			"",
			"02:03.000 --> 02:04.000",
			"no hours",
			"",
			"00:00:01.840 --> 00:00:06.080",
			"float-safe",
			"",
			"00:00:09.000 --> 00:00:10.000",
			"",
		].join("\r\n");
		expect(parseVtt(vtt)).toEqual([
			{ start: 1, end: 3.5, text: "First line second line & more" },
			{ start: 3723.456, end: 3725, text: "An hour in, loudly <3" },
			{ start: 123, end: 124, text: "no hours" },
			{ start: 1.84, end: 6.08, text: "float-safe" },
		]);
	});

	it("formats SubRip and filters cues by time", () => {
		const cues = parseVtt(SPEECH_VTT);
		expect(formatSrt(cues)).toBe(
			"1\n00:00:00,500 --> 00:00:02,000\nHello and welcome\n\n2\n00:00:02,000 --> 00:00:04,250\nto the cut.\n",
		);
		expect(formatSrt([])).toBe("");
		expect(cuesBetween(cues, undefined, undefined)).toHaveLength(2);
		expect(cuesBetween(cues, 2, undefined).map((c) => c.text)).toEqual(["to the cut."]);
		expect(cuesBetween(cues, undefined, 2).map((c) => c.text)).toEqual(["Hello and welcome"]);
	});

	it("round-trips through formatVtt and flattens to text", () => {
		const cues = parseVtt(SPEECH_VTT);
		expect(cues).toEqual([
			{ start: 0.5, end: 2, text: "Hello and welcome" },
			{ start: 2, end: 4.25, text: "to the cut." },
		]);
		expect(formatVtt(cues)).toBe(
			"WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nHello and welcome\n\n00:00:02.000 --> 00:00:04.250\nto the cut.\n",
		);
		expect(parseVtt(formatVtt([{ start: 3723.456, end: 3725, text: "x" }]))).toEqual([
			{ start: 3723.456, end: 3725, text: "x" },
		]);
		expect(cuesToText(cues)).toBe("Hello and welcome to the cut.");
	});
});

describe("createMuxAsset", () => {
	it("requests auto-generated English subtitles on the input", async () => {
		const cloud = new FakeCloud();
		cloud.install();
		const asset = await videoProvider(makeEnv()).createAsset({
			url: "https://example.com/in.mp4",
			resolutionTier: "1080p",
			passthrough: "video-1",
		});
		const created = cloud.muxRequests.find((r) => r.method === "POST");
		expect(await created?.json()).toMatchObject({
			inputs: [
				{
					url: "https://example.com/in.mp4",
					generated_subtitles: [{ language_code: "en", name: "English (generated)" }],
				},
			],
			video_quality: "basic",
			playback_policies: ["signed"],
		});
		// Generated at ingest: the text track is listed (preparing) once the asset is ready.
		cloud.finish(asset.id);
		expect(cloud.assets.get(asset.id)?.textTracks).toMatchObject([{ status: "preparing" }]);
	});
});

describe("GET /videos/:id/transcript", () => {
	it("guards corrections by revision and keeps search, downloads and restored transcripts in sync", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx, { duration: 30 });
		const path = `/videos/${video.id}/transcript`;
		const save = (revision: string | null, end: number, as = MEMBER) =>
			ctx.api.call(`/api${path}`, {
				method: "PUT",
				as,
				body: { revision, language: "en", cues: [{ start: 1, end, text: "Revised", speaker: "Alex" }] },
			});
		expect((await save(null, 2, VIEWER)).status).toBe(403);
		expect((await save(null, 1)).status).toBe(400);
		const first = await save(null, 2);
		expect(first.status).toBe(200);
		const { revision } = (await first.json()) as { revision: string };
		expect((await save(null, 3)).status).toBe(409);
		expect((await save(revision, 3)).status).toBe(200);
		expect((await save(revision, 4)).status).toBe(409);
		expect(await getDb(env).select().from(transcriptSegments)).toMatchObject([
			{ text: "Alex: Revised", endSeconds: 3 },
		]);
		await ctx.api.json(`/api/videos/${video.id}`, { method: "DELETE" });
		const { data } = await ctx.api.json<{ data: { id: string }[] }>("/api/trash");
		await ctx.api.json(`/api/trash/${data[0]?.id}/restore`, { method: "POST" });
		expect(await bodyText(await ctx.get(`${path}?format=srt`))).toContain("00:00:03,000\nAlex: Revised");
	});
	it("is preparing while the generated track is, then ready with cues, text and vtt", async () => {
		const ctx = await context();
		const { video, assetId } = await readyVideo(ctx, { textTracks: [generatedTrack("preparing")] });

		const preparing = await ctx.get(`/videos/${video.id}/transcript`);
		expect(preparing.status).toBe(200);
		expect(preparing.headers.get("retry-after")).toBe("30");
		expect(await preparing.json()).toEqual({ status: "preparing", language: "en", cues: [], text: "" });
		// No generate-subtitles call: one is already on its way.
		expect(ctx.cloud.muxRequests.filter((r) => r.method === "POST")).toHaveLength(0);
		// vtt/text fall back to the JSON status until ready.
		const early = await ctx.get(`/videos/${video.id}/transcript?format=vtt`);
		expect(early.headers.get("content-type")).toContain("application/json");

		ctx.cloud.finishSubtitles(assetId, SPEECH_VTT);
		const ready = await ctx.get(`/videos/${video.id}/transcript`);
		expect(ready.status).toBe(200);
		const body = (await ready.json()) as TranscriptResponse;
		expect(body).toEqual({
			status: "ready",
			language: "en",
			cues: [
				{ start: 0.5, end: 2, text: "Hello and welcome" },
				{ start: 2, end: 4.25, text: "to the cut." },
			],
			text: "Hello and welcome to the cut.",
		});
		// Fetched through the signed text-track URL (video audience).
		const [streamReq] = ctx.cloud.streamRequests;
		const streamUrl = new URL(streamReq?.url ?? "");
		expect(streamUrl.pathname).toMatch(/^\/pb-[^/]+\/text\/text-[^/]+\.vtt$/);
		await jwtVerify(streamUrl.searchParams.get("token") ?? "", publicKey, { audience: "v" });

		const vtt = await ctx.get(`/videos/${video.id}/transcript?format=vtt`);
		expect(vtt.headers.get("content-type")).toContain("text/vtt");
		expect(await vtt.text()).toBe(formatVtt(body.cues));
		const text = await ctx.get(`/videos/${video.id}/transcript?format=text`);
		expect(text.headers.get("content-type")).toContain("text/plain");
		expect(await text.text()).toBe("Hello and welcome to the cut.");
		const srt = await ctx.get(`/videos/${video.id}/transcript?format=srt`);
		expect(srt.headers.get("content-type")).toContain("application/x-subrip");
		expect(await bodyText(srt)).toBe(
			"1\n00:00:00,500 --> 00:00:02,000\nHello and welcome\n\n2\n00:00:02,000 --> 00:00:04,250\nto the cut.\n",
		);
		expect((await ctx.get(`/videos/${video.id}/transcript?format=docx`)).status).toBe(400);
	});

	it("filters cues with from/to seconds in every format", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx, { textTracks: [generatedTrack("ready", SPEECH_VTT)] });
		const late = (await (
			await ctx.get(`/videos/${video.id}/transcript?from=2`)
		).json()) as TranscriptResponse;
		expect(late.cues).toEqual([{ start: 2, end: 4.25, text: "to the cut." }]);
		expect(late.text).toBe("to the cut.");
		const early = (await (await ctx.get(`/videos/${video.id}/transcript?to=1`)).json()) as TranscriptResponse;
		expect(early.cues.map((c) => c.text)).toEqual(["Hello and welcome"]);
		const both = (await (
			await ctx.get(`/videos/${video.id}/transcript?from=1&to=3`)
		).json()) as TranscriptResponse;
		expect(both.cues).toHaveLength(2);
		const none = (await (
			await ctx.get(`/videos/${video.id}/transcript?from=10`)
		).json()) as TranscriptResponse;
		expect(none).toMatchObject({ status: "ready", cues: [], text: "" });
		const srt = await bodyText(await ctx.get(`/videos/${video.id}/transcript?format=srt&from=2`));
		expect(srt).toBe("1\n00:00:02,000 --> 00:00:04,250\nto the cut.\n");
		const text = await (await ctx.get(`/videos/${video.id}/transcript?format=text&to=1.5`)).text();
		expect(text).toBe("Hello and welcome");
		for (const query of ["from=3&to=1", "from=-1", "to=abc"]) {
			expect((await ctx.get(`/videos/${video.id}/transcript?${query}`)).status, query).toBe(400);
		}
	});

	it("indexes a ready transcript into transcript_segments once per asset", async () => {
		const ctx = await context();
		const { video, assetId } = await readyVideo(ctx, { textTracks: [generatedTrack("preparing")] });
		const segments = () =>
			getDb(env)
				.select()
				.from(transcriptSegments)
				.where(eq(transcriptSegments.videoId, video.id))
				.orderBy(asc(transcriptSegments.idx))
				.all();
		await ctx.get(`/videos/${video.id}/transcript`);
		expect(await segments()).toEqual([]);

		ctx.cloud.finishSubtitles(assetId, SPEECH_VTT);
		// A filtered read still indexes the whole transcript.
		await ctx.get(`/videos/${video.id}/transcript?from=3`);
		expect(await segments()).toEqual([
			{ videoId: video.id, assetId, idx: 0, startSeconds: 0.5, endSeconds: 2, text: "Hello and welcome" },
			{ videoId: video.id, assetId, idx: 1, startSeconds: 2, endSeconds: 4.25, text: "to the cut." },
		]);
		// A cache hit leaves the rows as they are.
		await getDb(env).update(transcriptSegments).set({ text: "kept" }).where(eq(transcriptSegments.idx, 0));
		await ctx.get(`/videos/${video.id}/transcript`);
		expect((await segments())[0]?.text).toBe("kept");

		// A new asset replaces the old asset's rows.
		const next = await readyVideo(ctx, {
			textTracks: [generatedTrack("ready", "WEBVTT\n\n00:00.000 --> 00:01.000\nNew cut\n")],
		});
		await getDb(env)
			.update(videos)
			.set({ muxAssetId: next.assetId, muxPlaybackId: next.playbackId })
			.where(eq(videos.id, video.id));
		await ctx.get(`/videos/${video.id}/transcript?format=vtt`);
		expect(await segments()).toEqual([
			{ videoId: video.id, assetId: next.assetId, idx: 0, startSeconds: 0, endSeconds: 1, text: "New cut" },
		]);
	});

	it("serves a cache hit from R2 without calling Mux", async () => {
		const ctx = await context();
		const { video, assetId } = await readyVideo(ctx, { textTracks: [generatedTrack("ready", SPEECH_VTT)] });
		expect((await ctx.get(`/videos/${video.id}/transcript`)).status).toBe(200);
		const cached = await env.BUCKET.get(transcriptCacheKey(video.id, assetId));
		expect(await cached?.json()).toMatchObject({ assetId, cues: [{ text: "Hello and welcome" }, {}] });
		const muxCalls = ctx.cloud.muxRequests.length;
		const streamCalls = ctx.cloud.streamRequests.length;

		const again = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(again.status).toBe("ready");
		expect(again.text).toBe("Hello and welcome to the cut.");
		expect(ctx.cloud.muxRequests).toHaveLength(muxCalls);
		expect(ctx.cloud.streamRequests).toHaveLength(streamCalls);
	});

	it("misses the cache after the asset changes and drops the old entry", async () => {
		const ctx = await context();
		const { video, assetId } = await readyVideo(ctx, { textTracks: [generatedTrack("ready", SPEECH_VTT)] });
		await ctx.get(`/videos/${video.id}/transcript`);
		// A reprocess swapped in a new asset with a different transcript.
		const next = await readyVideo(ctx, {
			textTracks: [generatedTrack("ready", "WEBVTT\n\n00:00.000 --> 00:01.000\nNew cut\n")],
		});
		await getDb(env)
			.update(videos)
			.set({ muxAssetId: next.assetId, muxPlaybackId: next.playbackId })
			.where(eq(videos.id, video.id))
			.run();
		const body = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(body.text).toBe("New cut");
		expect(await env.BUCKET.head(transcriptCacheKey(video.id, assetId))).toBeNull();
		expect(await env.BUCKET.head(transcriptCacheKey(video.id, next.assetId))).not.toBeNull();

		await deleteTranscriptCache(env, video.id);
		expect(await env.BUCKET.head(transcriptCacheKey(video.id, next.assetId))).toBeNull();
	});

	it("lazily requests subtitles for an older asset without a generated track", async () => {
		const ctx = await context();
		const { video, assetId } = await readyVideo(ctx);
		const first = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(first.status).toBe("preparing");
		const posts = ctx.cloud.muxRequests.filter((r) => r.method === "POST");
		expect(posts).toHaveLength(1);
		expect(new URL(posts[0]?.url ?? "").pathname).toBe(
			`/video/v1/assets/${assetId}/tracks/${ctx.cloud.audioTrackId(assetId)}/generate-subtitles`,
		);
		expect(await posts[0]?.json()).toEqual({
			generated_subtitles: [{ language_code: "en", name: "English (generated)" }],
		});

		// The next read sees the preparing track and doesn't ask again.
		expect(
			((await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse).status,
		).toBe("preparing");
		expect(ctx.cloud.muxRequests.filter((r) => r.method === "POST")).toHaveLength(1);

		ctx.cloud.finishSubtitles(assetId, SPEECH_VTT);
		const ready = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(ready.status).toBe("ready");
		expect(ready.cues).toHaveLength(2);
	});

	it("is unavailable for a video with no audio, without asking Mux to transcribe", async () => {
		const ctx = await context();
		const silent = await readyVideo(ctx, { noAudio: true, textTracks: [generatedTrack("preparing")] });
		expect(await (await ctx.get(`/videos/${silent.video.id}/transcript`)).json()).toEqual({
			status: "unavailable",
			language: null,
			cues: [],
			text: "",
		});
		const bare = await readyVideo(ctx, { noAudio: true });
		const body = (await (await ctx.get(`/videos/${bare.video.id}/transcript`)).json()) as TranscriptResponse;
		expect(body.status).toBe("unavailable");
		expect(ctx.cloud.muxRequests.filter((r) => r.method === "POST")).toHaveLength(0);
	});

	it("is unavailable when generation failed, and 409s a video that isn't ready", async () => {
		const ctx = await context();
		const { video } = await readyVideo(ctx, { textTracks: [generatedTrack("errored")] });
		const body = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(body.status).toBe("unavailable");
		expect(ctx.cloud.muxRequests.filter((r) => r.method === "POST")).toHaveLength(0);
		// Remembered per asset: the next read asks Mux nothing.
		const muxCalls = ctx.cloud.muxRequests.length;
		const again = (await (await ctx.get(`/videos/${video.id}/transcript`)).json()) as TranscriptResponse;
		expect(again.status).toBe("unavailable");
		expect(ctx.cloud.muxRequests).toHaveLength(muxCalls);
		const processing = await seedVideo(ctx.folderId, { status: "processing" });
		expect((await ctx.get(`/videos/${processing}/transcript`)).status).toBe(409);
	});
});

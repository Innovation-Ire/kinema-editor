// Media index (apps/worker/media/index): sampling and chunking, the pipeline with
// in-memory Workers AI, Vectorize and Mux, the Mux webhook triggers, re-index,
// the shot routes, and visual / spoken / shot search with key visibility.
// Nothing here calls real AI, Vectorize or Mux.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListResponse, SearchHit } from "#shared/contract.ts";
import type { MediaIndex, Shot } from "#shared/operations/media-index.ts";
import { getDb } from "../db/client.ts";
import {
	mediaIndexRuns,
	shotTags,
	transcriptChunks,
	videoFrames,
	videoShots,
} from "../db/schema/media-index.ts";
import { events as eventsTable, videos } from "../db/schema.ts";
import { chunkTranscript } from "../media/index/chunks.ts";
import { depsFromEnv, EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../media/index/deps.ts";
import { RetryLaterError } from "../media/index/pipeline.ts";
import { handleIndexJob, handleMediaIndexBatch } from "../media/index/queue.ts";
import { type IndexJob, MEDIA_INDEX_MESSAGE_KIND } from "../media/index/runs.ts";
import { frameBudget, muxThumbnailLimit, sampleFrameTimes } from "../media/index/sampling.ts";
import { keepRelevant, mergeRanges } from "../media/index/search.ts";
import { shotSpans } from "../media/index/shots.ts";
import { sweepMediaIndex } from "../media/index/sweep.ts";
import { parseShotManifest } from "../mux/client.ts";
import { ADMIN, MEMBER, resetTables, seedFolder, seedVideo, setup, VIEWER } from "./api-helpers.ts";
import { FakeCloud, hmacHex, makeEnv, mediaApi, seedKey, withKey } from "./media-fixtures.ts";

// ---------------------------------------------------------------------------
// Fakes

const STOP = new Set(["a", "an", "the", "of", "at", "on", "in", "to", "and", "or", "with", "is"]);

/** Bag-of-words embedding: words hashed into 768 dims, unit length. Same words, same direction. */
function embedWords(text: string): number[] {
	const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
	for (const word of text.toLowerCase().split(/[^a-z]+/)) {
		if (!word || STOP.has(word)) continue;
		let h = 5381;
		for (const ch of word) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
		v[h % EMBEDDING_DIMENSIONS] = (v[h % EMBEDDING_DIMENSIONS] ?? 0) + 1;
	}
	const norm = Math.hypot(...v) || 1;
	return v.map((x) => x / norm);
}

/** env.AI: text is embedded by its words (prefix stripped); an image by the words its bytes spell. */
class FakeAi {
	calls = 0;
	async run(model: string, inputs: Record<string, unknown>) {
		if (model !== EMBEDDING_MODEL) throw new Error(`unexpected model ${model}`);
		this.calls++;
		let texts: string[];
		if (Array.isArray(inputs.input)) {
			texts = (inputs.input as string[]).map((t) => t.replace(/^.*?\| (query|text): /, ""));
		} else {
			const messages = inputs.messages as { content: { image_url: { url: string } }[] }[][];
			texts = messages.map((m) => atob(m[0]?.content[0]?.image_url.url.split(",")[1] ?? ""));
		}
		return { data: texts.map((t, index) => ({ embedding: embedWords(t), index })) };
	}
}

type Stored = { namespace: string; values: number[]; metadata: Record<string, unknown> };
type Filter = Record<string, string | { $eq?: string; $in?: string[] }>;

/** env.MEDIA_INDEX: namespaces, $eq / $in metadata filters, cosine scores. */
class FakeVectorize {
	vectors = new Map<string, Stored>();
	queries: { namespace?: string; filter?: Filter; topK?: number }[] = [];
	async upsert(
		vectors: { id: string; values: number[]; namespace: string; metadata: Record<string, unknown> }[],
	) {
		for (const v of vectors) {
			if (v.values.length !== EMBEDDING_DIMENSIONS) throw new Error("bad dimensions");
			this.vectors.set(v.id, { namespace: v.namespace, values: v.values, metadata: v.metadata });
		}
		return { mutationId: "m" };
	}
	async query(vector: number[], options: { namespace?: string; filter?: Filter; topK?: number }) {
		this.queries.push(options);
		const matches = [...this.vectors.entries()]
			.filter(([, v]) => v.namespace === options.namespace)
			.filter(([, v]) =>
				Object.entries(options.filter ?? {}).every(([key, cond]) => {
					const value = v.metadata[key] as string;
					if (typeof cond === "string") return value === cond;
					if (cond.$eq !== undefined) return value === cond.$eq;
					return cond.$in?.includes(value) ?? true;
				}),
			)
			.map(([id, v]) => ({ id, score: v.values.reduce((s, x, i) => s + x * (vector[i] ?? 0), 0) }))
			.sort((a, b) => b.score - a.score)
			.slice(0, options.topK ?? 5);
		return { matches, count: matches.length };
	}
	async deleteByIds(ids: string[]) {
		for (const id of ids) this.vectors.delete(id);
		return { mutationId: "m" };
	}
	ids(videoId: string): string[] {
		return [...this.vectors.keys()].filter((id) => id.startsWith(`${videoId}:`)).sort();
	}
}

class FakeQueue {
	sent: { body: IndexJob; options?: { delaySeconds?: number } }[] = [];
	async send(body: IndexJob, options?: { delaySeconds?: number }) {
		this.sent.push({ body, options });
	}
}

/** What a thumbnail at `t` shows (the fake image's bytes are its words). */
type Scene = (t: number) => string;
type ShotsJob = { status: "pending" | "completed" | "errored"; starts: number[] };

/**
 * Mux beyond FakeCloud: shots (GET/POST /assets/:id/shots), the manifest and
 * contact sheets on artifacts.test, and signed thumbnails on image.mux.com
 * (the JWT's `time` picks the scene).
 */
class FakeMuxMedia {
	shots = new Map<string, ShotsJob>();
	scenes = new Map<string, Scene>();
	shotRequests: string[] = [];
	thumbnails: number[] = [];
	thumbnailStatus = 200;
	constructor(readonly cloud: FakeCloud) {}

	install(): void {
		this.cloud.install();
		const inner = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input as RequestInfo, init);
			const url = new URL(req.url);
			const shotsPath = /^\/video\/v1\/assets\/([^/]+)\/shots$/.exec(url.pathname);
			if (url.host === "api.mux.com" && shotsPath)
				return this.shotsApi(req, decodeURIComponent(shotsPath[1] ?? ""));
			if (url.host === "artifacts.test") return this.artifact(url);
			if (url.host === "image.mux.com") return this.thumbnail(url);
			return inner(input, init);
		});
	}

	private async shotsApi(req: Request, assetId: string): Promise<Response> {
		let job = this.shots.get(assetId);
		if (req.method === "POST") {
			this.shotRequests.push(assetId);
			job = { status: "pending", starts: [] };
			this.shots.set(assetId, job);
		}
		if (!job) return Response.json({ error: { type: "not_found" } }, { status: 404 });
		return Response.json({
			data: {
				status: job.status,
				shots_manifest_url:
					job.status === "completed" ? `https://artifacts.test/${assetId}/manifest.json` : undefined,
			},
		});
	}

	private artifact(url: URL): Response {
		const [, assetId, file] = url.pathname.split("/");
		const job = this.shots.get(assetId ?? "");
		if (file === "manifest.json" && job) {
			return Response.json({
				shots: job.starts.map((start, i) => ({
					start_time: start,
					shot_preview_image_url: `https://artifacts.test/${assetId}/shot_${i}.webp`,
				})),
			});
		}
		const sheet = /^shot_(\d+)\.webp$/.exec(file ?? "");
		if (sheet && job) {
			const asset = [...this.cloud.assets.values()].find((a) => a.id === assetId);
			const scene = this.scenes.get(asset?.playbackId ?? "");
			return new Response(scene ? `${scene(job.starts[Number(sheet[1])] ?? 0)} sheet` : "nothing");
		}
		return new Response("not found", { status: 404 });
	}

	private thumbnail(url: URL): Response {
		const playbackId = url.pathname.split("/")[1] ?? "";
		const token = url.searchParams.get("token") ?? "";
		const claims = JSON.parse(atob((token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as {
			time?: number;
			sub?: string;
		};
		if (claims.sub !== playbackId) return new Response("bad token", { status: 403 });
		if (this.thumbnailStatus !== 200) return new Response("slow down", { status: this.thumbnailStatus });
		const t = Number(claims.time ?? 0);
		this.thumbnails.push(t);
		return new Response(this.scenes.get(playbackId)?.(t) ?? "nothing", {
			headers: { "content-type": "image/jpeg" },
		});
	}
}

// ---------------------------------------------------------------------------
// Setup

let signing: Partial<Env>;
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
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	let binary = "";
	for (const b of pkcs8) binary += String.fromCharCode(b);
	signing = {
		MUX_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----\n`,
		MUX_SIGNING_KEY: "kid-index",
	};
});

let ai: FakeAi;
let vectorize: FakeVectorize;
let queue: FakeQueue;
let cloud: FakeCloud;
let mux: FakeMuxMedia;
let vars: Partial<Env>;
let team: Awaited<ReturnType<typeof setup>>["team"];

beforeEach(async () => {
	await resetTables();
	const db = getDb(env);
	await db.batch([
		db.delete(mediaIndexRuns),
		db.delete(videoShots),
		db.delete(shotTags),
		db.delete(videoFrames),
		db.delete(transcriptChunks),
	]);
	({ team } = await setup());
	ai = new FakeAi();
	vectorize = new FakeVectorize();
	queue = new FakeQueue();
	cloud = new FakeCloud();
	mux = new FakeMuxMedia(cloud);
	mux.install();
	vars = {
		...signing,
		AI: ai as unknown as Ai,
		MEDIA_INDEX: vectorize as unknown as VectorizeIndex,
		INDEX_QUEUE: queue as unknown as Queue,
	};
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const testEnv = () => makeEnv(vars);
const api = () => mediaApi(vars);

const CAROUSEL = "carousel night";
const CAR = "red car daylight";
const VTT = `WEBVTT

00:00:01.000 --> 00:00:08.000
Welcome to the fairground on opening night.

00:00:40.000 --> 00:00:52.000
The quarterly revenue numbers look strong this year.
`;

/**
 * A ready 60 s clip in `folderId`: a carousel at night for 30 s, then a red
 * car; Mux shots at 0 and 30 (completed unless `shots` says otherwise); a
 * ready generated transcript.
 */
async function seedClip(
	folderId: string,
	options: { shots?: ShotsJob | null; title?: string; scene?: Scene } = {},
): Promise<{ id: string; assetId: string; playbackId: string }> {
	const n = crypto.randomUUID();
	const assetId = `asset-${n}`;
	const playbackId = `pb-${n}`;
	const id = await seedVideo(folderId, {
		title: options.title ?? "Fairground B-roll",
		kind: "raw",
		status: "ready",
		durationSeconds: 60,
		muxAssetId: assetId,
		muxPlaybackId: playbackId,
	});
	cloud.assets.set(assetId, {
		id: assetId,
		status: "ready",
		playbackId,
		passthrough: id,
		tier: "1080p",
		inputUrl: "",
		duration: 60,
		textTracks: [
			{
				id: `text-${n}`,
				status: "ready",
				languageCode: "en",
				name: "English",
				textSource: "generated_vod",
				vtt: VTT,
			},
		],
	});
	if (options.shots !== null)
		mux.shots.set(assetId, options.shots ?? { status: "completed", starts: [0, 30] });
	mux.scenes.set(playbackId, options.scene ?? ((t) => (t < 30 ? CAROUSEL : CAR)));
	return { id, assetId, playbackId };
}

const job = (videoId: string, extra: Partial<IndexJob> = {}): IndexJob => ({
	kind: MEDIA_INDEX_MESSAGE_KIND,
	videoId,
	reason: "asset_ready",
	...extra,
});

async function indexStatus(videoId: string): Promise<MediaIndex> {
	return (await api().json<{ index: MediaIndex }>(`/api/videos/${videoId}/index`)).index;
}

async function search(query: string, options: Parameters<ReturnType<typeof api>["json"]>[1] = {}) {
	return await api().json<ListResponse<SearchHit>>(`/api/search?${query}`, options);
}

// ---------------------------------------------------------------------------

describe("pure parts", () => {
	it("keeps the thumbnail budget: half of Mux's limit, shot middles first", () => {
		expect(muxThumbnailLimit(60)).toBe(10); // under 100 s: 10
		expect(muxThumbnailLimit(3600)).toBe(360); // one per 10 s
		expect(frameBudget(60)).toBe(5);
		for (const duration of [5, 60, 99, 100, 600, 3600, 4 * 3600]) {
			const times = sampleFrameTimes(duration, [
				{ start: 0, end: duration / 2 },
				{ start: duration / 2, end: duration },
			]);
			expect(times.length).toBeLessThanOrEqual(frameBudget(duration));
			expect(times.length).toBeLessThanOrEqual(muxThumbnailLimit(duration) / 2);
			expect(new Set(times).size).toBe(times.length);
			expect(times.every((t) => t >= 0 && t <= duration)).toBe(true);
		}
		const times = sampleFrameTimes(60, [
			{ start: 0, end: 30 },
			{ start: 30, end: 60 },
		]);
		// Every shot gets frames (a 30 s shot gets two, evenly spread).
		expect(times).toEqual([7.5, 22.5, 37.5, 52.5]);
		// Over budget: one frame per shot first, longest shots first.
		const tight = sampleFrameTimes(60, [
			{ start: 0, end: 50 },
			{ start: 50, end: 52 },
			{ start: 52, end: 54 },
			{ start: 54, end: 56 },
			{ start: 56, end: 58 },
			{ start: 58, end: 60 },
		]);
		expect(tight).toHaveLength(5);
		expect(tight).toContain(25);
	});

	it("parses the shots manifest (either preview key) into spans that cover the clip", () => {
		const parsed = parseShotManifest({
			shots: [
				{ start_time: 1.0133, shot_preview_image_url: "https://a/0.webp" },
				{ start_time: 12.5, shot_previewimage_url: "https://a/1.webp" },
			],
		});
		expect(parsed.map((s) => s.previewUrl)).toEqual(["https://a/0.webp", "https://a/1.webp"]);
		expect(shotSpans(parsed, 20).map(({ start, end }) => [start, end])).toEqual([
			[0, 12.5],
			[12.5, 20],
		]);
	});

	it("chunks transcripts by 30 s, breaking after a silence", () => {
		const chunks = chunkTranscript([
			{ start: 0, end: 10, text: "one" },
			{ start: 10, end: 25, text: "two" },
			{ start: 25, end: 33, text: "three" },
			{ start: 33, end: 36, text: "four" },
			{ start: 80, end: 90, text: "five" },
			{ start: 90, end: 91, text: " " },
		]);
		expect(chunks).toEqual([
			{ start: 0, end: 33, text: "one two three" },
			{ start: 33, end: 36, text: "four" },
			{ start: 80, end: 90, text: "five" },
		]);
	});

	it("merges touching ranges per clip and keeps only matches near the best", () => {
		const r = (videoId: string, start: number, end: number, score: number) => ({
			videoId,
			start,
			end,
			score,
			source: "visual" as const,
			thumbnailT: start,
			snippet: null,
			shotId: null,
		});
		const merged = mergeRanges([
			r("a", 0, 10, 0.7),
			r("a", 11, 20, 0.9),
			r("b", 0, 5, 0.8),
			r("a", 40, 50, 0.6),
		]);
		expect(merged.map((m) => [m.videoId, m.start, m.end, m.score])).toEqual([
			["a", 0, 20, 0.9],
			["b", 0, 5, 0.8],
			["a", 40, 50, 0.6],
		]);
		expect(
			keepRelevant(
				[
					{ id: "1", score: 0.7 },
					{ id: "2", score: 0.6 },
					{ id: "3", score: 0.5 },
				],
				"frames",
			).map((m) => m.id),
		).toEqual(["1"]);
	});
});

describe("pipeline", () => {
	it("indexes shots, frames, contact sheets and speech, then reports ready", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);

		const outcome = await handleIndexJob(testEnv(), job(clip.id));
		expect(outcome).toEqual({ kind: "done", status: "ready" });

		const index = await indexStatus(clip.id);
		expect(index).toMatchObject({
			status: "ready",
			indexVersion: 1,
			steps: { shots: "done", frames: "done", transcript: "done" },
			counts: { shots: 2 },
		});
		expect(index.counts.frames).toBeGreaterThan(0);
		expect(index.counts.frames).toBeLessThanOrEqual(frameBudget(60));
		expect(mux.thumbnails.length).toBe(index.counts.frames);
		expect(index.counts.transcriptChunks).toBe(2);

		// Vectors: namespace = team, metadata for filtering, one per frame, sheet and chunk.
		const ids = vectorize.ids(clip.id);
		expect(ids.filter((id) => id.includes(":1:f"))).toHaveLength(index.counts.frames);
		expect(ids.filter((id) => id.includes(":1:h"))).toHaveLength(2);
		expect(ids.filter((id) => id.includes(":1:s"))).toHaveLength(2);
		const frame = vectorize.vectors.get(`${clip.id}:1:f0`);
		expect(frame?.namespace).toBe(team.id);
		expect(frame?.metadata).toMatchObject({
			kind: "frame",
			folderId: folder,
			videoId: clip.id,
			source: "mux_thumbnail",
		});

		// Shots: auto tags from the embedded labels, a signed thumbnail and the contact sheet.
		const shots = await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`);
		expect(shots.data.map((s) => [s.start, s.end])).toEqual([
			[0, 30],
			[30, 60],
		]);
		expect(shots.data[0]?.autoTags).toEqual(expect.arrayContaining(["a carousel", "a photo taken at night"]));
		expect(shots.data[1]?.autoTags).toEqual(expect.arrayContaining(["a car"]));
		expect(shots.data[0]?.thumbnailUrl).toMatch(/^https:\/\/image\.mux\.com\/pb-.*\/thumbnail\.jpg\?token=/);
		expect(shots.data[0]?.previewUrl).toBe(`https://artifacts.test/${clip.assetId}/shot_0.webp`);

		// Frames are cached in R2: a forced re-index fetches no thumbnails from Mux.
		const fetched = mux.thumbnails.length;
		await handleIndexJob(testEnv(), job(clip.id, { reason: "reindex", force: true }));
		expect(mux.thumbnails.length).toBe(fetched);
		await env.BUCKET.delete(
			(await env.BUCKET.list({ prefix: `index/${clip.id}/` })).objects.map((o) => o.key),
		);
	});

	it("waits for pending shots with one delayed re-check, then indexes", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder, { shots: { status: "pending", starts: [] } });

		expect(await handleIndexJob(testEnv(), job(clip.id))).toMatchObject({ kind: "wait" });
		expect(queue.sent).toHaveLength(1);
		expect(queue.sent[0]?.body).toMatchObject({ reason: "wake", waits: 1 });
		expect(queue.sent[0]?.options?.delaySeconds).toBeGreaterThan(0);
		expect(await indexStatus(clip.id)).toMatchObject({
			status: "running",
			steps: { shots: "waiting", frames: "waiting", transcript: "done" },
		});

		// A trigger while the re-check is pending doesn't schedule a second one.
		await handleIndexJob(testEnv(), job(clip.id, { reason: "transcript_ready" }));
		expect(queue.sent).toHaveLength(1);

		mux.shots.set(clip.assetId, { status: "completed", starts: [0, 30] });
		expect(await handleIndexJob(testEnv(), queue.sent[0]?.body as IndexJob)).toEqual({
			kind: "done",
			status: "ready",
		});
		expect((await indexStatus(clip.id)).counts.shots).toBe(2);
	});

	it("requests shots for older assets only when asked, else samples evenly", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder, { shots: null });

		expect(await handleIndexJob(testEnv(), job(clip.id))).toEqual({ kind: "done", status: "ready" });
		expect(mux.shotRequests).toEqual([]);
		expect(await indexStatus(clip.id)).toMatchObject({ steps: { shots: "unavailable", frames: "done" } });

		const outcome = await handleIndexJob(testEnv(), job(clip.id, { reason: "backfill", requestShots: true }));
		expect(mux.shotRequests).toEqual([clip.assetId]);
		expect(outcome).toMatchObject({ kind: "wait" });
	});

	it("retries a thumbnail rate limit later and marks the run failed after the last attempt", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		mux.thumbnailStatus = 429;
		await expect(handleIndexJob(testEnv(), job(clip.id))).rejects.toBeInstanceOf(RetryLaterError);

		const message = (attempts: number) => ({
			body: job(clip.id),
			attempts,
			ack: vi.fn(),
			retry: vi.fn(),
		});
		const first = message(1);
		await handleMediaIndexBatch([first as unknown as Message<unknown>], testEnv());
		expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
		expect(first.ack).not.toHaveBeenCalled();

		const last = message(10);
		await handleMediaIndexBatch([last as unknown as Message<unknown>], testEnv());
		expect(last.ack).toHaveBeenCalled();
		expect(await indexStatus(clip.id)).toMatchObject({ status: "failed" });
		expect((await indexStatus(clip.id)).error).toMatch(/429/);
	});

	it("re-index: a new generation replaces vectors and keeps manual tags", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));
		const before = vectorize.ids(clip.id);
		expect(before.every((id) => id.includes(":1:"))).toBe(true);

		const shot = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[0] as Shot;
		await api().json(`/api/shots/${shot.id}`, {
			method: "PATCH",
			body: { people: ["Ryan"], tags: ["hero"] },
		});

		const queued = await api().json<{ index: MediaIndex }>(
			`/api/videos/${clip.id}/index`,
			{ method: "POST", body: {} },
			202,
		);
		expect(queued.index.status).toBe("queued");
		expect(queue.sent.at(-1)?.body).toMatchObject({ reason: "reindex", force: true, requestShots: true });

		await handleIndexJob(testEnv(), queue.sent.at(-1)?.body as IndexJob);
		const after = vectorize.ids(clip.id);
		expect(after.length).toBe(before.length);
		expect(after.every((id) => id.includes(":2:"))).toBe(true);

		const again = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[0] as Shot;
		expect(again.id).toBe(shot.id);
		expect(again).toMatchObject({ people: ["Ryan"], tags: ["hero"] });
		await env.BUCKET.delete(
			(await env.BUCKET.list({ prefix: `index/${clip.id}/` })).objects.map((o) => o.key),
		);
	});

	it("re-index of a clip that isn't playable is a 409; viewers can't", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const processing = await seedVideo(folder, { status: "processing" });
		const res = await api().call(`/api/videos/${processing}/index`, { method: "POST", body: {} });
		expect(res.status).toBe(409);
		const clip = await seedClip(folder);
		const denied = await api().call(`/api/videos/${clip.id}/index`, { method: "POST", body: {}, as: VIEWER });
		expect(denied.status).toBe(403);
	});

	it("sweep: re-queues outdated versions and purges a deleted video's index", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));
		const db = getDb(env);

		await db.update(mediaIndexRuns).set({ indexVersion: 0 }).where(eq(mediaIndexRuns.videoId, clip.id)).run();
		const swept = await sweepMediaIndex(testEnv(), db);
		expect(swept.queued).toBeGreaterThanOrEqual(1);
		expect(queue.sent.map((m) => m.body)).toContainEqual(
			expect.objectContaining({ videoId: clip.id, reason: "version" }),
		);

		await db.delete(videos).where(eq(videos.id, clip.id)).run();
		expect((await sweepMediaIndex(testEnv(), db)).deleted).toBe(1);
		expect(vectorize.ids(clip.id)).toEqual([]);
		expect(await db.select().from(videoShots).where(eq(videoShots.videoId, clip.id)).all()).toEqual([]);
		expect(await db.select().from(videoFrames).where(eq(videoFrames.videoId, clip.id)).all()).toEqual([]);
		expect((await env.BUCKET.list({ prefix: `index/${clip.id}/` })).objects).toEqual([]);
	});
});

describe("Mux webhook triggers", () => {
	async function deliver(event: unknown) {
		const body = JSON.stringify(event);
		const t = Math.floor(Date.now() / 1000);
		const sig = await hmacHex("whsec-test", `${t}.${body}`);
		return await api().raw("/webhooks/mux", {
			method: "POST",
			body,
			headers: { "content-type": "application/json", "mux-signature": `t=${t},v1=${sig}` },
		});
	}

	it("queues indexing when shots or a text track are ready, and ignores audio tracks", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);

		expect(
			(
				await deliver({
					type: "video.asset.shots.ready",
					object: { type: "asset", id: clip.assetId },
					data: {},
				})
			).status,
		).toBe(200);
		await deliver({
			type: "video.asset.track.ready",
			data: { id: "track-1", type: "text", asset_id: clip.assetId },
		});
		await deliver({
			type: "video.asset.track.ready",
			data: { id: "track-2", type: "audio", asset_id: clip.assetId },
		});
		await deliver({ type: "video.asset.shots.ready", data: { asset_id: "asset-unknown" } });

		expect(queue.sent.map((m) => [m.body.videoId, m.body.reason])).toEqual([
			[clip.id, "shots_ready"],
			[clip.id, "transcript_ready"],
		]);
	});
});

describe("shots and search", () => {
	it("PATCH /shots/:id sets tags and people; members can, viewers can't", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));
		const shot = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[1] as Shot;

		const denied = await api().call(`/api/shots/${shot.id}`, {
			method: "PATCH",
			body: { tags: ["x"] },
			as: VIEWER,
		});
		expect(denied.status).toBe(403);
		const stale = await api().call(`/api/shots/${shot.id}`, {
			method: "PATCH",
			body: { tags: ["x"] },
			headers: { "if-match": '"0"' },
		});
		expect(stale.status).toBe(412);

		const { shot: updated } = await api().json<{ shot: Shot }>(`/api/shots/${shot.id}`, {
			method: "PATCH",
			body: { people: ["Ryan", "ryan", "Maya"], tags: ["Hero shot"] },
			as: MEMBER,
		});
		expect(updated).toMatchObject({ people: ["Ryan", "Maya"], tags: ["Hero shot"] });
		expect(updated.etag).not.toBe(shot.etag);

		const missing = await api().call("/api/shots/sh_nope", { method: "PATCH", body: { tags: ["x"] } });
		expect(missing.status).toBe(404);
	});

	it("finds footage by picture, speech and tagged people, as timed ranges with thumbnails", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));

		const frames = await search("types=frames&q=carousel%20at%20night");
		expect(frames.data.length).toBeGreaterThan(0);
		const hit = frames.data[0] as SearchHit;
		expect(hit).toMatchObject({ type: "frame", id: clip.id, videoId: clip.id, source: "visual" });
		expect(hit.t).toBeGreaterThanOrEqual(0);
		expect(hit.end).toBeLessThanOrEqual(30);
		expect(hit.thumbnailUrl).toMatch(/^https:\/\/image\.mux\.com\//);
		expect(hit.path?.at(-1)?.id).toBe(folder);
		expect(frames.data.every((h) => (h.t ?? 0) < 30)).toBe(true);

		const speech = await search("types=speech&q=quarterly%20revenue%20numbers");
		expect(speech.data).toHaveLength(1);
		expect(speech.data[0]).toMatchObject({
			type: "speech",
			videoId: clip.id,
			t: 40,
			end: 52,
			source: "speech",
		});
		expect(speech.data[0]?.snippet).toContain("quarterly revenue");

		expect((await search("types=frames&q=snowy%20mountains")).data).toEqual([]);

		const shot = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[1] as Shot;
		await api().json(`/api/shots/${shot.id}`, { method: "PATCH", body: { people: ["Ryan Gosling"] } });
		const people = await search("types=shots&q=ryan");
		expect(people.data).toHaveLength(1);
		expect(people.data[0]).toMatchObject({
			type: "shot",
			videoId: clip.id,
			shotId: shot.id,
			t: 30,
			end: 60,
			source: "person",
			score: 1,
		});
		expect((await search("types=shots&q=carousel")).data[0]).toMatchObject({
			shotId: expect.any(String),
			source: "tag",
		});
	});

	it("media types are opt-in and need media:read", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));
		const calls = ai.calls;

		const plain = await search("q=fairground");
		expect(plain.data.every((h) => ["folder", "video", "comment", "transcript"].includes(h.type))).toBe(true);
		expect(ai.calls).toBe(calls);

		const token = await seedKey(ADMIN, ["folders:read", "videos:read"]);
		const res = await api().call("/api/search?types=frames&q=carousel", withKey(token));
		expect(res.status).toBe(403);
	});

	it("a folder-limited key sees only its folders' hits, even when vector metadata is stale", async () => {
		const mine = await seedFolder(team.id, "Mine");
		const other = await seedFolder(team.id, "Other");
		const visible = await seedClip(mine, { title: "Visible" });
		const hidden = await seedClip(other, { title: "Hidden" });
		await handleIndexJob(testEnv(), job(visible.id));
		await handleIndexJob(testEnv(), job(hidden.id));

		// The hidden clip's vectors claim the key's folder (as after a move, before re-index).
		for (const [id, v] of vectorize.vectors) {
			if (id.startsWith(`${hidden.id}:`)) v.metadata.folderId = mine;
		}

		const token = await seedKey(ADMIN, ["folders:read", "videos:read", "media:read"], { folderIds: [mine] });
		for (const [types, q] of [
			["frames", "carousel at night"],
			["speech", "quarterly revenue numbers"],
			["shots", "carousel"],
		]) {
			const page = await search(`types=${types}&q=${encodeURIComponent(q ?? "")}`, withKey(token));
			expect(page.data.length, types).toBeGreaterThan(0);
			expect(page.data.every((h) => h.videoId === visible.id)).toBe(true);
		}
		// Vectorize was filtered by namespace and folder too.
		expect(vectorize.queries.at(-1)).toMatchObject({ namespace: team.id });
		expect(vectorize.queries.every((q) => JSON.stringify(q.filter).includes(mine))).toBe(true);

		// Another team's namespace is never queried.
		expect(vectorize.queries.every((q) => q.namespace === team.id)).toBe(true);

		// The full-access admin sees both.
		const all = await search("types=frames&q=carousel%20night");
		expect(new Set(all.data.map((h) => h.videoId))).toEqual(new Set([visible.id, hidden.id]));
	});
});

describe("shots by id, tag edits and kind-filtered media search", () => {
	it("GET /shots/:id reads one shot; folder-limited keys can't see others' shots", async () => {
		const mine = await seedFolder(team.id, "Mine");
		const other = await seedFolder(team.id, "Other");
		const clip = await seedClip(mine);
		const hidden = await seedClip(other);
		await handleIndexJob(testEnv(), job(clip.id));
		await handleIndexJob(testEnv(), job(hidden.id));
		const listed = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[1] as Shot;
		const { shot } = await api().json<{ shot: Shot }>(`/api/shots/${listed.id}`);
		expect(shot).toMatchObject({ id: listed.id, videoId: clip.id, start: 30, end: 60, etag: listed.etag });
		expect(shot.thumbnailUrl).toMatch(/^https:\/\/image\.mux\.com\//);
		expect((await api().call("/api/shots/sh_nope")).status).toBe(404);

		const hiddenShot = (await api().json<ListResponse<Shot>>(`/api/videos/${hidden.id}/shots`))
			.data[0] as Shot;
		const token = await seedKey(ADMIN, ["videos:read", "videos:write", "media:read"], { folderIds: [mine] });
		expect((await api().call(`/api/shots/${listed.id}`, withKey(token))).status).toBe(200);
		expect((await api().call(`/api/shots/${hiddenShot.id}`, withKey(token))).status).toBe(404);
		const edit = await api().call(`/api/shots/${hiddenShot.id}/tags`, {
			...withKey(token),
			method: "PATCH",
			body: { addTags: ["x"] },
		});
		expect(edit.status).toBe(404);
		expect(
			(await getDb(env).select().from(shotTags).where(eq(shotTags.shotId, hiddenShot.id))).filter(
				(t) => t.kind !== "auto",
			),
		).toEqual([]);
	});

	it("PATCH /shots/:id/tags adds and removes by difference, with one event per change", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const clip = await seedClip(folder);
		await handleIndexJob(testEnv(), job(clip.id));
		const shot = (await api().json<ListResponse<Shot>>(`/api/videos/${clip.id}/shots`)).data[0] as Shot;
		await api().json(`/api/shots/${shot.id}`, {
			method: "PATCH",
			body: { tags: ["wide", "night"], people: ["Maya"] },
		});

		const { shot: edited } = await api().json<{ shot: Shot }>(`/api/shots/${shot.id}/tags`, {
			method: "PATCH",
			as: MEMBER,
			body: { addTags: ["Hero", "NIGHT"], removeTags: ["Wide", "never-there"], addPeople: ["Ryan", "maya"] },
		});
		expect(edited).toMatchObject({ tags: ["night", "Hero"], people: ["Maya", "Ryan"] });

		const events = (await getDb(env).select().from(eventsTable)).filter(
			(e) => e.type === "video.shot.updated",
		);
		const last = events.at(-1)?.data as { shot: Shot; previous: Shot };
		expect(last.previous).toMatchObject({ tags: ["wide", "night"], people: ["Maya"] });
		expect(last.shot).toMatchObject({ tags: ["night", "Hero"], people: ["Maya", "Ryan"] });

		// Nothing to change: same shot, same etag, no event.
		const count = events.length;
		const { shot: same } = await api().json<{ shot: Shot }>(`/api/shots/${shot.id}/tags`, {
			method: "PATCH",
			body: { addTags: ["hero"], removePeople: ["nobody"] },
		});
		expect(same.etag).toBe(edited.etag);
		expect(
			(await getDb(env).select().from(eventsTable)).filter((e) => e.type === "video.shot.updated"),
		).toHaveLength(count);

		// If-Match, viewers, an empty edit and the per-shot cap.
		const stale = await api().call(`/api/shots/${shot.id}/tags`, {
			method: "PATCH",
			body: { removeTags: ["hero"] },
			headers: { "if-match": `"${shot.etag}"` },
		});
		expect(stale.status).toBe(412);
		const viewer = await api().call(`/api/shots/${shot.id}/tags`, {
			method: "PATCH",
			body: { addTags: ["x"] },
			as: VIEWER,
		});
		expect(viewer.status).toBe(403);
		expect((await api().call(`/api/shots/${shot.id}/tags`, { method: "PATCH", body: {} })).status).toBe(400);
		const many = Array.from({ length: 29 }, (_, i) => `t${i}`);
		const tooMany = await api().call(`/api/shots/${shot.id}/tags`, {
			method: "PATCH",
			body: { addTags: many },
		});
		expect(tooMany.status).toBe(400);
	});

	it("kind narrows frame, speech and shot hits", async () => {
		const folder = await seedFolder(team.id, "Fairground");
		const raw = await seedClip(folder, { title: "Raw" });
		const cut = await seedClip(folder, { title: "Cut" });
		await getDb(env).update(videos).set({ kind: "cut" }).where(eq(videos.id, cut.id));
		await handleIndexJob(testEnv(), job(raw.id));
		await handleIndexJob(testEnv(), job(cut.id));
		for (const shotOf of [raw.id, cut.id]) {
			const shot = (await api().json<ListResponse<Shot>>(`/api/videos/${shotOf}/shots`)).data[0] as Shot;
			await api().json(`/api/shots/${shot.id}/tags`, { method: "PATCH", body: { addPeople: ["Ryan"] } });
		}
		for (const [types, q] of [
			["frames", "carousel at night"],
			["speech", "quarterly revenue numbers"],
			["shots", "ryan"],
		] as const) {
			const both = await search(`types=${types}&q=${encodeURIComponent(q)}`);
			expect(new Set(both.data.map((h) => h.videoId)), types).toEqual(new Set([raw.id, cut.id]));
			for (const [kind, id] of [
				["raw", raw.id],
				["cut", cut.id],
			] as const) {
				const only = await search(`types=${types}&kind=${kind}&q=${encodeURIComponent(q)}`);
				expect(only.data.length, `${types} ${kind}`).toBeGreaterThan(0);
				expect(
					only.data.every((h) => h.videoId === id),
					`${types} ${kind}`,
				).toBe(true);
			}
		}
	});
});

describe("deps", () => {
	it("batches embeddings and validates their size", async () => {
		const deps = depsFromEnv(testEnv());
		const texts = Array.from({ length: 120 }, (_, i) => `word${i}`);
		const calls = ai.calls;
		expect(await deps.embedDocuments(texts)).toHaveLength(120);
		expect(ai.calls - calls).toBe(3);

		const broken = depsFromEnv(
			makeEnv({ AI: { run: async () => ({ data: [{ embedding: [1, 2], index: 0 }] }) } as unknown as Ai }),
		);
		await expect(broken.embedQueries(["x"])).rejects.toThrow();
	});
});

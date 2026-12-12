// Single-request PUT uploads and server-side imports from a URL. The import
// consumer runs against a fake upstream (handleImportBatch's fetch seam) and
// the local R2 binding; Mux is the fake in media-fixtures.ts.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KinemaEvent } from "#shared/api.ts";
import { MAX_PUT_UPLOAD_BYTES, type Upload, type Video } from "#shared/contract.ts";
import { handleImportBatch, type ImportDeps, type ImportMessage } from "../api/imports.ts";
import { getDb } from "../db/client.ts";
import { events, videoFiles, videos } from "../db/schema.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup, userId, VIEWER } from "./api-helpers.ts";
import { FakeCloud, makeEnv, mediaApi } from "./media-fixtures.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	await resetTables();
});

const db = () => getDb(env);
const MiB = 1024 ** 2;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic, non-repeating-ish bytes. */
function bytesOf(size: number, seed = 7): Uint8Array {
	const out = new Uint8Array(size);
	let x = seed;
	for (let i = 0; i < size; i++) {
		x = (x * 1103515245 + 12345) >>> 0;
		out[i] = x >>> 24;
	}
	return out;
}

/** A body stream with no known length, in `chunk`-byte pieces, pulled only on demand; `beforeChunk` runs before each one. */
function streamOf(bytes: Uint8Array, chunk = 256 * 1024, beforeChunk?: (offset: number) => Promise<void>) {
	let offset = 0;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (offset >= bytes.length) {
					controller.close();
					return;
				}
				await beforeChunk?.(offset);
				const end = Math.min(bytes.length, offset + chunk);
				controller.enqueue(bytes.slice(offset, end));
				offset = end;
			},
		},
		{ highWaterMark: 0 },
	);
}

async function fileRow(videoId: string, role: "source" | "proxy" = "source") {
	const row = await db()
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)))
		.get();
	if (!row) throw new Error("no file row");
	return row;
}

async function videoRow(id: string) {
	const row = await db().select().from(videos).where(eq(videos.id, id)).get();
	if (!row) throw new Error("no video");
	return row;
}

async function storedBytes(key: string): Promise<Uint8Array | null> {
	const object = await env.BUCKET.get(key);
	return object ? new Uint8Array(await object.arrayBuffer()) : null;
}

async function uploadEvents() {
	return await db().select().from(events).where(eq(events.type, "video.upload.completed")).all();
}

async function context() {
	const cloud = new FakeCloud();
	cloud.install();
	const { team } = await setup();
	const folderId = await seedFolder(team.id, "Shoot");
	const videoId = await seedVideo(folderId, { kind: "raw", status: "uploading" });
	return { cloud, folderId, videoId };
}

// ---------------------------------------------------------------------------
// PUT /videos/:videoId/files/:role

describe("PUT /videos/:id/files/:role", () => {
	const api = mediaApi();
	const put = (videoId: string, body: BodyInit, headers: Record<string, string>, query = "", as = MEMBER) =>
		api.raw(`/api/videos/${videoId}/files/source${query}`, { method: "PUT", body, headers, as });

	it("serves an uploaded photo inline without a video encode", async () => {
		const { cloud, videoId } = await context();
		const bytes = Uint8Array.from(
			atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="),
			(c) => c.charCodeAt(0),
		);
		const res = await put(
			videoId,
			bytes,
			{ "content-type": "image/png", "content-length": String(bytes.length) },
			"?filename=cover.png",
		);
		expect(await res.json()).toMatchObject({ video: { status: "ready", codec: "image/png" } });
		expect(cloud.assets.size).toBe(0);
		const { url } = await api.json<{ url: string }>(`/api/videos/${videoId}/files/source/download?inline=1`);
		expect(new URL(url).searchParams.get("response-content-type")).toBe("image/png");
		const photos = await api.json<{ data: Video[] }>("/api/videos?media=photo");
		expect(photos.data.map((item) => item.id)).toEqual([videoId]);
		const clips = await api.json<{ data: Video[] }>("/api/videos?media=video");
		expect(clips.data).toHaveLength(0);
	});
	it("stores the body, marks the file ready and starts processing", async () => {
		const { cloud, videoId } = await context();
		const bytes = bytesOf(4096);
		const sha = await sha256Hex(bytes);
		const res = await put(
			videoId,
			bytes,
			{ "content-type": "video/mp4", "content-length": String(bytes.length) },
			`?filename=clip%201.mp4&sha256=${sha.toUpperCase()}`,
		);
		expect(res.status).toBe(200);
		const { video } = (await res.json()) as { video: Video };
		expect(video.status).toBe("processing");
		expect(video.source).toMatchObject({
			status: "ready",
			method: "put",
			filename: "clip 1.mp4",
			contentType: "video/mp4",
			sizeBytes: 4096,
			sha256: sha,
			uploadedBytes: null,
			uploadedFraction: null,
			uploadId: null,
			error: null,
		});
		const key = `raw/${videoId}/source/clip 1.mp4`;
		expect(await storedBytes(key)).toEqual(bytes);
		expect((await env.BUCKET.head(key))?.httpMetadata?.contentType).toBe("video/mp4");
		const asset = cloud.assets.get((await videoRow(videoId)).muxAssetId ?? "");
		expect(new URL(asset?.inputUrl ?? "").pathname).toBe(`/kinema-test/raw/${videoId}/source/clip%201.mp4`);
		const [event] = await uploadEvents();
		expect(event?.data).toMatchObject({ role: "source", method: "put" });
		expect(event?.actorUserId).toBe(await userId(MEMBER));

		// Already there: a second PUT is refused.
		const again = await put(videoId, bytes, { "content-length": String(bytes.length) });
		expect(again.status).toBe(409);
		expect(((await again.json()) as { error: { code: string } }).error.code).toBe("file_exists");
	});

	it("defaults the filename to the role and the type to octet-stream", async () => {
		const { videoId } = await context();
		const res = await put(videoId, bytesOf(10), { "content-length": "10" });
		expect(res.status).toBe(200);
		const row = await fileRow(videoId);
		expect(row).toMatchObject({ filename: "source", key: `raw/${videoId}/source/source`, sha256: null });
		expect(row.contentType).toBeTruthy();
	});

	it("needs Content-Length (411) and refuses more than 100 MB (413)", async () => {
		const { videoId } = await context();
		const noLength = await put(videoId, streamOf(bytesOf(10)), { "content-type": "video/mp4" });
		expect(noLength.status).toBe(411);
		expect(((await noLength.json()) as { error: { code: string } }).error.code).toBe("length_required");

		const big = await put(videoId, streamOf(bytesOf(10)), {
			"content-type": "video/mp4",
			"content-length": String(MAX_PUT_UPLOAD_BYTES + 1),
		});
		expect(big.status).toBe(413);
		const error = ((await big.json()) as { error: { code: string; hint: string } }).error;
		expect(error.code).toBe("payload_too_large");
		expect(error.hint).toContain("/uploads");
		expect((await fileRow(videoId)).status).toBe("missing");
	});

	it("refuses a body whose SHA-256 doesn't match and stores nothing", async () => {
		const { cloud, videoId } = await context();
		const bytes = bytesOf(2048);
		const res = await put(videoId, bytes, { "content-length": "2048" }, `?sha256=${"0".repeat(64)}`);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
		const row = await fileRow(videoId);
		expect(row).toMatchObject({ status: "failed", method: "put" });
		expect(row.error).toMatch(/SHA-256/);
		expect(await env.BUCKET.head(`raw/${videoId}/source/source`)).toBeNull();
		expect(await videoRow(videoId)).toMatchObject({ status: "failed" });
		expect(cloud.assets.size).toBe(0);

		// A failed video and file recover with a good PUT.
		const ok = await put(videoId, bytes, { "content-length": "2048" }, `?sha256=${await sha256Hex(bytes)}`);
		expect(ok.status).toBe(200);
		expect((await videoRow(videoId)).status).toBe("processing");
	});

	it("replaces a multipart upload in flight", async () => {
		const { cloud, videoId } = await context();
		const start = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/source/uploads`,
			{
				method: "POST",
				as: MEMBER,
				body: { filename: "a.mov", contentType: "video/quicktime", sizeBytes: 999 },
			},
			201,
		);
		const res = await put(videoId, bytesOf(100), { "content-length": "100" }, "?filename=b.mp4");
		expect(res.status).toBe(200);
		expect(cloud.aborted).toEqual([start.upload.uploadId]);
		expect(await fileRow(videoId)).toMatchObject({
			status: "ready",
			method: "put",
			uploadId: null,
			partCount: null,
			sizeBytes: 100,
		});
		const gone = await api.call(`/api/uploads/${encodeURIComponent(start.upload.uploadId)}/parts`);
		expect(gone.status).toBe(404);
	});

	it("is refused to viewers", async () => {
		const { videoId } = await context();
		expect((await put(videoId, bytesOf(10), { "content-length": "10" }, "", VIEWER)).status).toBe(403);
	});
});

// ---------------------------------------------------------------------------
// POST /videos/:videoId/files/:role/import and the consumer

class FakeMessage implements Message<unknown> {
	readonly id = crypto.randomUUID();
	readonly timestamp = new Date();
	acked = false;
	retried: QueueRetryOptions | null = null;
	constructor(
		readonly body: unknown,
		readonly attempts = 1,
	) {}
	ack(): void {
		this.acked = true;
	}
	retry(options: QueueRetryOptions = {}): void {
		this.retried = options;
	}
}

type Upstream = (url: string, init: RequestInit) => Promise<Response>;

/** Records every upstream request; answers from `routes` by URL (without the query). */
function upstream(routes: Record<string, () => Response | Promise<Response>>) {
	const requests: { url: string; redirect: RequestInit["redirect"] }[] = [];
	const fetch: Upstream = async (url, init) => {
		requests.push({ url, redirect: init.redirect });
		const u = new URL(url);
		const route = routes[`${u.origin}${u.pathname}`];
		if (!route) throw new Error(`unexpected upstream fetch: ${url}`);
		return await route();
	};
	return { fetch, requests };
}

async function importContext() {
	const ctx = await context();
	const sent: ImportMessage[] = [];
	const queue = {
		send: async (message: ImportMessage) => {
			sent.push(message);
		},
		sendBatch: async () => {},
	} as unknown as Queue;
	const vars = { WEBHOOK_QUEUE: queue } as Partial<Env>;
	const api = mediaApi(vars);
	const consumerEnv = makeEnv(vars);
	const start = async (body: Record<string, unknown>, status = 202) =>
		await api.json<{ video: Video }>(
			`/api/videos/${ctx.videoId}/files/source/import`,
			{ method: "POST", as: MEMBER, body },
			status,
		);
	const consume = async (message: FakeMessage, deps: Partial<ImportDeps>) => {
		await handleImportBatch([message], consumerEnv, deps);
		return message;
	};
	return { ...ctx, api, sent, start, consume, consumerEnv };
}

describe("POST /videos/:id/files/:role/import", () => {
	it("answers 202 with the file importing and queues the job", async () => {
		const { videoId, sent, start } = await importContext();
		const url = "https://media.example.com/shoots/Interview%20A.mov?X-Amz-Signature=secret&X-Amz-Expires=600";
		const { video } = await start({ url, sizeBytes: 5000, sha256: "AB".repeat(32) });
		expect(video.status).toBe("uploading");
		expect(video.source).toMatchObject({
			status: "uploading",
			method: "import",
			filename: "Interview A.mov",
			sizeBytes: 5000,
			uploadedBytes: 0,
			uploadedFraction: 0,
			importUrl: "https://media.example.com/shoots/Interview%20A.mov",
			sha256: "ab".repeat(32),
			error: null,
		});
		expect(video.source.uploadId).toMatch(/^imp_/);
		expect(JSON.stringify(video)).not.toContain("secret");

		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			kind: "import",
			importId: video.source.uploadId,
			videoId,
			role: "source",
			url,
			key: `raw/${videoId}/source/Interview A.mov`,
			sizeBytes: 5000,
			sha256: "ab".repeat(32),
			selfHost: "localhost",
			actor: { userId: await userId(MEMBER), keyId: null },
		});
	});

	it("refuses private, loopback and non-https URLs at request time", async () => {
		const { videoId, sent, api } = await importContext();
		for (const url of [
			"https://127.0.0.1/a.mov",
			"https://10.0.0.5/a.mov",
			"https://[::1]/a.mov",
			"https://metadata.internal/a.mov",
			"https://user:pw@media.example.com/a.mov",
			"https://localhost/a.mov",
		]) {
			const res = await api.call(`/api/videos/${videoId}/files/source/import`, {
				method: "POST",
				as: MEMBER,
				body: { url },
			});
			expect(res.status, url).toBe(400);
			const error = ((await res.json()) as { error: { code: string; message: string } }).error;
			expect(error.code, url).toBe("invalid_url");
			expect(error.message, url).toMatch(/^Import URLs/);
		}
		const http = await api.call(`/api/videos/${videoId}/files/source/import`, {
			method: "POST",
			as: MEMBER,
			body: { url: "http://media.example.com/a.mov" },
		});
		expect(http.status).toBe(400);
		expect(sent).toHaveLength(0);
		expect((await fileRow(videoId)).status).toBe("missing");
	});
});

describe("import consumer", () => {
	const URL_A = "https://media.example.com/a.mov";

	it("imports a small file in one put, then processes and emits video.upload.completed", async () => {
		const { cloud, videoId, sent, start, consume } = await importContext();
		const bytes = bytesOf(3000);
		await start({ url: `${URL_A}?sig=1`, sha256: await sha256Hex(bytes) });
		const up = upstream({
			[URL_A]: () =>
				new Response(bytes, { headers: { "content-type": "video/quicktime", "content-length": "3000" } }),
		});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(message).toMatchObject({ acked: true, retried: null });
		expect(up.requests).toEqual([{ url: `${URL_A}?sig=1`, redirect: "manual" }]);

		const row = await fileRow(videoId);
		expect(row).toMatchObject({
			status: "ready",
			method: "import",
			sizeBytes: 3000,
			contentType: "video/quicktime",
			uploadId: null,
			error: null,
		});
		expect(await storedBytes(`raw/${videoId}/source/a.mov`)).toEqual(bytes);
		const video = await videoRow(videoId);
		expect(video.status).toBe("processing");
		expect(cloud.assets.get(video.muxAssetId ?? "")).toBeDefined();
		const [event] = await uploadEvents();
		expect(event?.data).toMatchObject({ role: "source", method: "import" });
		expect((event?.data as KinemaEvent["data"]).video).toMatchObject({ id: videoId });
		expect(event?.actorUserId).toBe(await userId(MEMBER));

		// A duplicate delivery finds the import finished and does nothing.
		const again = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(again.acked).toBe(true);
		expect(up.requests).toHaveLength(1);
	});

	it("streams a large file in parts, updating progress after each, and checks sha256", async () => {
		const { videoId, sent, start, consume, api } = await importContext();
		const bytes = bytesOf(11 * MiB + 123);
		await start({ url: URL_A, sizeBytes: bytes.length, sha256: await sha256Hex(bytes) });
		const seen: number[] = [];
		const up = upstream({
			[URL_A]: () =>
				new Response(
					streamOf(bytes, MiB, async (offset) => {
						if (offset % (5 * MiB) === 0) seen.push((await fileRow(videoId)).uploadedBytes ?? -1);
					}),
				),
		});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch, partSizeBytes: 5 * MiB });
		expect(message.acked).toBe(true);
		// Progress as each part landed: 0, then 5 MiB, then 10 MiB.
		expect(seen).toEqual([0, 5 * MiB, 10 * MiB]);
		expect(await fileRow(videoId)).toMatchObject({ status: "ready", sizeBytes: bytes.length });
		const stored = await storedBytes(`raw/${videoId}/source/a.mov`);
		expect(stored?.length).toBe(bytes.length);
		expect(await sha256Hex(stored ?? new Uint8Array())).toBe(await sha256Hex(bytes));
		const { data } = await api.json<{ data: Video["source"][] }>(`/api/videos/${videoId}/files`);
		expect(data[0]).toMatchObject({ status: "ready", method: "import", uploadedBytes: null });
	});

	it("reports uploadedBytes and uploadedFraction while a multipart import runs", async () => {
		const { videoId, sent, start, consume, api } = await importContext();
		const bytes = bytesOf(10 * MiB);
		await start({ url: URL_A, sizeBytes: bytes.length });
		let midway: Video["source"] | undefined;
		const up = upstream({
			[URL_A]: () =>
				new Response(
					streamOf(bytes, MiB, async (offset) => {
						if (offset === 6 * MiB) {
							midway = (await api.json<{ data: Video["source"][] }>(`/api/videos/${videoId}/files`)).data[0];
						}
					}),
				),
		});
		await consume(new FakeMessage(sent[0]), { fetch: up.fetch, partSizeBytes: 5 * MiB });
		expect(midway).toMatchObject({ status: "uploading", uploadedBytes: 5 * MiB, uploadedFraction: 0.5 });
	});

	it("fails a multipart import whose bytes don't hash to sha256", async () => {
		const { videoId, sent, start, consume } = await importContext();
		const bytes = bytesOf(6 * MiB);
		await start({ url: URL_A, sha256: "1".repeat(64) });
		const up = upstream({ [URL_A]: () => new Response(streamOf(bytes, MiB)) });
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch, partSizeBytes: 5 * MiB });
		expect(message).toMatchObject({ acked: true, retried: null });
		const row = await fileRow(videoId);
		expect(row).toMatchObject({ status: "failed", uploadId: null });
		expect(row.error).toMatch(/SHA-256/);
		expect(await env.BUCKET.head(`raw/${videoId}/source/a.mov`)).toBeNull();
		expect(await videoRow(videoId)).toMatchObject({ status: "failed" });
	});

	it("follows redirects, checking every hop", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A });
		const up = upstream({
			[URL_A]: () => new Response(null, { status: 302, headers: { location: "/moved/a.mov" } }),
			"https://media.example.com/moved/a.mov": () =>
				new Response(null, { status: 307, headers: { location: "https://cdn.example.net/a.mov?t=1" } }),
			"https://cdn.example.net/a.mov": () =>
				new Response(bytesOf(100), { headers: { "content-length": "100" } }),
		});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(message.acked).toBe(true);
		expect(up.requests).toEqual([
			{ url: URL_A, redirect: "manual" },
			{ url: "https://media.example.com/moved/a.mov", redirect: "manual" },
			{ url: "https://cdn.example.net/a.mov?t=1", redirect: "manual" },
		]);
		expect(await fileRow(videoId)).toMatchObject({ status: "ready", sizeBytes: 100 });
	});

	it("refuses a redirect to a private address without fetching it", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A });
		const up = upstream({
			[URL_A]: () =>
				new Response(null, {
					status: 301,
					headers: { location: "https://169.254.169.254/latest/meta-data/" },
				}),
		});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(message).toMatchObject({ acked: true, retried: null });
		expect(up.requests).toHaveLength(1);
		const row = await fileRow(videoId);
		expect(row.status).toBe("failed");
		expect(row.error).toMatch(/redirected somewhere not allowed/);
	});

	it("stops after five redirects", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A });
		const up = upstream({ [URL_A]: () => new Response(null, { status: 302, headers: { location: URL_A } }) });
		await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(up.requests).toHaveLength(6);
		expect((await fileRow(videoId)).error).toMatch(/more than 5 times/);
	});

	it("fails when the size doesn't match sizeBytes, by header or by count", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A, sizeBytes: 500 });
		const byHeader = upstream({
			[URL_A]: () => new Response(bytesOf(400), { headers: { "content-length": "400" } }),
		});
		const first = await consume(new FakeMessage(sent[0]), { fetch: byHeader.fetch });
		expect(first).toMatchObject({ acked: true, retried: null });
		expect((await fileRow(videoId)).error).toMatch(/400 bytes; sizeBytes said 500/);

		// Unknown length: counted while streaming.
		await db().update(videoFiles).set({ status: "missing" }).where(eq(videoFiles.videoId, videoId));
		await start({ url: URL_A, sizeBytes: 500 });
		const byCount = upstream({ [URL_A]: () => new Response(streamOf(bytesOf(700), 100)) });
		await consume(new FakeMessage(sent[1]), { fetch: byCount.fetch, partSizeBytes: 5 * MiB });
		expect((await fileRow(videoId)).error).toMatch(/more than the 500 bytes/);
	});

	it("fails on an upstream 404 without retrying", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A });
		const up = upstream({ [URL_A]: () => new Response("nope", { status: 404 }) });
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(message).toMatchObject({ acked: true, retried: null });
		const row = await fileRow(videoId);
		expect(row).toMatchObject({ status: "failed", uploadId: null, error: "The URL answered HTTP 404." });
		const video = await videoRow(videoId);
		expect(video).toMatchObject({
			status: "failed",
			errorMessage: "Import failed. The URL answered HTTP 404.",
		});
	});

	it("retries 5xx and network errors with backoff, then gives up", async () => {
		const { videoId, sent, start, consume } = await importContext();
		await start({ url: URL_A });
		const up = upstream({ [URL_A]: () => new Response("busy", { status: 503 }) });
		const first = await consume(new FakeMessage(sent[0], 1), { fetch: up.fetch });
		expect(first).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
		expect(await fileRow(videoId)).toMatchObject({
			status: "uploading",
			error: "The URL answered HTTP 503. Retrying.",
		});
		const second = await consume(new FakeMessage(sent[0], 2), {
			fetch: async () => {
				throw new TypeError("Network connection lost.");
			},
		});
		expect(second.retried).toEqual({ delaySeconds: 120 });
		expect((await fileRow(videoId)).error).toBe("Couldn't reach media.example.com. Retrying.");

		const last = await consume(new FakeMessage(sent[0], 4), { fetch: up.fetch });
		expect(last).toMatchObject({ acked: true, retried: null });
		expect(await fileRow(videoId)).toMatchObject({ status: "failed", error: "The URL answered HTTP 503." });
	});

	it("skips an import that was cancelled or replaced", async () => {
		const { videoId, sent, start, consume, api } = await importContext();
		const { video } = await start({ url: URL_A });
		const cancelled = await api.json<{ video: Video }>(
			`/api/uploads/${encodeURIComponent(video.source.uploadId ?? "")}`,
			{ method: "DELETE", as: MEMBER },
		);
		expect(cancelled.video.source).toMatchObject({ status: "missing", uploadId: null });
		const up = upstream({});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch });
		expect(message.acked).toBe(true);
		expect(up.requests).toHaveLength(0);

		// Replaced by a second import of the same URL: only the newer job runs.
		await start({ url: URL_A });
		await start({ url: URL_A });
		const ok = upstream({
			[URL_A]: () => new Response(bytesOf(10), { headers: { "content-length": "10" } }),
		});
		await consume(new FakeMessage(sent[1]), { fetch: ok.fetch });
		expect(ok.requests).toHaveLength(0);
		await consume(new FakeMessage(sent[2]), { fetch: ok.fetch });
		expect(ok.requests).toHaveLength(1);
		expect((await fileRow(videoId)).status).toBe("ready");
	});

	it("stops mid-stream when another upload replaces the import", async () => {
		const { videoId, sent, start, consume, api } = await importContext();
		await start({ url: URL_A });
		const up = upstream({
			[URL_A]: () =>
				new Response(
					streamOf(bytesOf(12 * MiB), MiB, async (offset) => {
						if (offset === 6 * MiB) {
							await api.json(
								`/api/videos/${videoId}/files/source/uploads`,
								{
									method: "POST",
									body: { filename: "b.mov", contentType: "video/quicktime", sizeBytes: 10 },
								},
								201,
							);
						}
					}),
				),
		});
		const message = await consume(new FakeMessage(sent[0]), { fetch: up.fetch, partSizeBytes: 5 * MiB });
		expect(message.acked).toBe(true);
		expect(await fileRow(videoId)).toMatchObject({ status: "uploading", method: "multipart" });
		expect(await env.BUCKET.head(`raw/${videoId}/source/a.mov`)).toBeNull();
	});

	it("fails an import that outlasts the deadline, and re-queues one that started late", async () => {
		const { videoId, sent, start, consumerEnv, api } = await importContext();
		await start({ url: URL_A });
		let clock = 0;
		const deps: Partial<ImportDeps> = {
			now: () => clock,
			deadlineMs: 1000,
			partSizeBytes: 5 * MiB,
			fetch: async () =>
				new Response(
					streamOf(bytesOf(6 * MiB), MiB, async () => {
						clock += 300;
					}),
				),
		};
		const message = new FakeMessage(sent[0]);
		await handleImportBatch([message], consumerEnv, deps);
		expect(message.acked).toBe(true);
		expect((await fileRow(videoId)).error).toMatch(/longer than 13 minutes/);

		// Second in a batch, after the first used the time: re-queued, not failed.
		await db().update(videoFiles).set({ status: "missing" }).where(eq(videoFiles.videoId, videoId));
		const other = await seedVideo((await videoRow(videoId)).projectId, { status: "uploading" });
		await start({ url: URL_A });
		await api.json(
			`/api/videos/${other}/files/source/import`,
			{ method: "POST", as: MEMBER, body: { url: "https://media.example.com/b.mov" } },
			202,
		);
		clock = 0;
		const first = new FakeMessage(sent[1]);
		const second = new FakeMessage(sent[2]);
		await handleImportBatch([first, second], consumerEnv, deps);
		expect(first.acked).toBe(true);
		expect(second.acked).toBe(true);
		expect(sent).toHaveLength(4);
		expect(sent[3]).toEqual(sent[2]);
		expect(await fileRow(other)).toMatchObject({ status: "uploading", method: "import", error: null });
	});
});

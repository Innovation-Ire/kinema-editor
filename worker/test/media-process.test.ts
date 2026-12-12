import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiError, Video } from "#shared/contract.ts";
import { reconcileMuxAssets, STALE_UPLOAD_MS, sweepStaleUploads } from "../cron.ts";
import { videoFiles, videos } from "../db/schema.ts";
import { processVideo, reprocessVideo } from "../media/process.ts";
import { verifyMuxSignature } from "../mux/webhook-verify.ts";
import { startMultipart } from "../storage/r2.ts";
import {
	FakeCloud,
	hmacHex,
	makeEnv,
	type Seeded,
	seed,
	seedReadyFile,
	seedVideo,
	signedWebhook,
	testApp,
} from "./media-fixtures.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

async function setup() {
	const cloud = new FakeCloud();
	cloud.install();
	const env = makeEnv();
	const s = await seed(env);
	return { cloud, env, s };
}

async function videoRow(s: Seeded, id: string) {
	const row = await s.db.select().from(videos).where(eq(videos.id, id)).get();
	if (!row) throw new Error("video missing");
	return row;
}

describe("processing rule", () => {
	it("prefers the proxy when both files are ready", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "source");
		await seedReadyFile(s, video.id, "proxy");
		const row = await processVideo(env, s.db, video.id);
		expect(row).toMatchObject({ status: "processing", muxInputRole: "proxy" });
		expect(new URL(cloud.assets.get(row?.muxAssetId ?? "")?.inputUrl ?? "").pathname).toContain("/proxy/");
	});

	it("doesn't re-ingest when the source lands after a proxy-based asset exists", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "proxy");
		const first = await processVideo(env, s.db, video.id);
		expect(cloud.assets.size).toBe(1);

		await seedReadyFile(s, video.id, "source");
		const again = await processVideo(env, s.db, video.id);
		expect(again?.muxAssetId).toBe(first?.muxAssetId);
		expect(again?.muxInputRole).toBe("proxy");
		expect(cloud.assets.size).toBe(1);

		// Same once the proxy asset is playing.
		cloud.finish(first?.muxAssetId ?? "");
		await reconcileMuxAssets(env, s.db);
		expect((await processVideo(env, s.db, video.id))?.status).toBe("ready");
		expect(cloud.assets.size).toBe(1);
	});

	it("does nothing without a ready file", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		expect(await processVideo(env, s.db, video.id)).toMatchObject({ status: "uploading", muxAssetId: null });
		expect(cloud.muxRequests).toHaveLength(0);
	});

	it("retries from the source after Mux rejects the proxy", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "proxy");
		const first = await processVideo(env, s.db, video.id);
		cloud.finish(first?.muxAssetId ?? "", "errored");
		await reconcileMuxAssets(env, s.db);
		expect(await videoRow(s, video.id)).toMatchObject({
			status: "failed",
			errorMessage: "Input file is corrupt",
		});

		await seedReadyFile(s, video.id, "source");
		const retried = await processVideo(env, s.db, video.id);
		expect(retried).toMatchObject({ status: "processing", muxInputRole: "source", errorMessage: null });
		expect(retried?.muxAssetId).not.toBe(first?.muxAssetId);
		expect(cloud.deletedAssets).toContain(first?.muxAssetId);
	});
});

describe("webhook signature", () => {
	const body = '{"type":"video.asset.ready"}';
	const now = 1_765_000_000_000;
	const t = Math.floor(now / 1000);

	it("accepts a valid signature inside the window", async () => {
		const sig = await hmacHex("secret", `${t}.${body}`);
		expect(await verifyMuxSignature("secret", `t=${t},v1=${sig}`, body, now)).toEqual({ ok: true });
		// Clock skew up to 5 minutes either way.
		expect(await verifyMuxSignature("secret", `t=${t},v1=${sig}`, body, now + 299_000)).toEqual({ ok: true });
		// Several v1 values (secret rotation): any match wins.
		expect(await verifyMuxSignature("secret", `t=${t},v1=${"0".repeat(64)},v1=${sig}`, body, now)).toEqual({
			ok: true,
		});
	});

	it("rejects bad signatures, tampering, replays and a missing secret", async () => {
		const sig = await hmacHex("secret", `${t}.${body}`);
		const header = `t=${t},v1=${sig}`;
		expect(await verifyMuxSignature("other", header, body, now)).toEqual({
			ok: false,
			reason: "bad_signature",
		});
		expect(await verifyMuxSignature("secret", header, `${body} `, now)).toEqual({
			ok: false,
			reason: "bad_signature",
		});
		expect(await verifyMuxSignature("secret", header, body, now + 301_000)).toEqual({
			ok: false,
			reason: "stale",
		});
		expect(await verifyMuxSignature("secret", header, body, now - 301_000)).toEqual({
			ok: false,
			reason: "stale",
		});
		expect(await verifyMuxSignature("", header, body, now)).toEqual({ ok: false, reason: "no_secret" });
		expect(await verifyMuxSignature(undefined, header, body, now)).toEqual({
			ok: false,
			reason: "no_secret",
		});
		expect(await verifyMuxSignature("secret", null, body, now)).toEqual({
			ok: false,
			reason: "missing_header",
		});
		expect(await verifyMuxSignature("secret", `v1=${sig}`, body, now)).toEqual({
			ok: false,
			reason: "malformed_header",
		});
		expect(await verifyMuxSignature("secret", `t=${t},v1=zz`, body, now)).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});
});

describe("webhook transitions", () => {
	it("401s unsigned requests and when the secret is unset", async () => {
		const { env, s } = await setup();
		const app = testApp(s.user);
		const event = { type: "video.asset.ready", data: { id: "x" } };
		const unsigned = await app.request("/webhooks/mux", { method: "POST", body: JSON.stringify(event) }, env);
		expect(unsigned.status).toBe(401);
		const noSecret = await app.request(
			"/webhooks/mux",
			await signedWebhook(event, "any-secret"),
			makeEnv({ MUX_WEBHOOK_SECRET: "" }),
		);
		expect(noSecret.status).toBe(401);
		const stale = await app.request(
			"/webhooks/mux",
			await signedWebhook(event, "whsec-test", Math.floor(Date.now() / 1000) - 600),
			env,
		);
		expect(stale.status).toBe(401);
	});

	it("video.asset.ready fills metadata and marks ready; replays are idempotent", async () => {
		const { cloud, env, s } = await setup();
		const app = testApp(s.user);
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "proxy");
		const processing = await processVideo(env, s.db, video.id);
		const assetId = processing?.muxAssetId ?? "";
		cloud.finish(assetId);

		const event = { type: "video.asset.ready", data: { id: assetId, passthrough: video.id } };
		const res = await app.request("/webhooks/mux", await signedWebhook(event), env);
		expect(res.status).toBe(200);
		const ready = await videoRow(s, video.id);
		expect(ready).toMatchObject({
			status: "ready",
			muxAssetId: assetId,
			muxPlaybackId: cloud.assets.get(assetId)?.playbackId,
			durationSeconds: 12.5,
			width: 1920,
			height: 1080,
			frameRate: 23.976,
			codec: "h264",
			errorMessage: null,
		});

		const replay = await app.request("/webhooks/mux", await signedWebhook(event), env);
		expect(replay.status).toBe(200);
		expect(await videoRow(s, video.id)).toMatchObject({ status: "ready", muxAssetId: assetId });
	});

	it("video.asset.errored marks failed; non-standard input is ignored", async () => {
		const { cloud, env, s } = await setup();
		const app = testApp(s.user);
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "source");
		const assetId = (await processVideo(env, s.db, video.id))?.muxAssetId ?? "";

		const nonStandard = { type: "video.asset.non_standard_input_detected", data: { id: assetId } };
		expect((await app.request("/webhooks/mux", await signedWebhook(nonStandard), env)).status).toBe(200);
		expect((await videoRow(s, video.id)).status).toBe("processing");

		cloud.finish(assetId, "errored");
		const errored = { type: "video.asset.errored", data: { id: assetId } };
		expect((await app.request("/webhooks/mux", await signedWebhook(errored), env)).status).toBe(200);
		expect(await videoRow(s, video.id)).toMatchObject({
			status: "failed",
			errorMessage: "Input file is corrupt",
		});
	});

	it("ignores assets it doesn't know", async () => {
		const { env, s } = await setup();
		const app = testApp(s.user);
		const event = { type: "video.asset.ready", data: { id: "asset-unknown" } };
		const res = await app.request("/webhooks/mux", await signedWebhook(event), env);
		expect(res.status).toBe(200);
	});
});

describe("reprocess", () => {
	it("builds a pending asset from the source and swaps it in when ready", async () => {
		const { cloud, env, s } = await setup();
		const app = testApp(s.user);
		const video = await seedVideo(s, { resolutionTier: "1080p" });
		await seedReadyFile(s, video.id, "proxy");
		const oldAsset = (await processVideo(env, s.db, video.id))?.muxAssetId ?? "";
		cloud.finish(oldAsset);
		await reconcileMuxAssets(env, s.db);
		const playing = await videoRow(s, video.id);
		expect(playing.status).toBe("ready");
		await seedReadyFile(s, video.id, "source");

		const res = await app.request(
			`/api/videos/${video.id}/reprocess`,
			{
				method: "POST",
				body: JSON.stringify({ resolutionTier: "2160p" }),
				headers: { "content-type": "application/json" },
			},
			env,
		);
		expect(res.status).toBe(200);
		const { video: shown } = (await res.json()) as { video: Video };
		expect(shown).toMatchObject({ resolutionTier: "1080p", pendingResolutionTier: "2160p" });
		const pending = await videoRow(s, video.id);
		expect(pending).toMatchObject({
			status: "ready",
			muxAssetId: oldAsset,
			muxPlaybackId: playing.muxPlaybackId,
			pendingResolutionTier: "2160p",
			resolutionTier: "1080p",
		});
		const newAsset = cloud.assets.get(pending.pendingMuxAssetId ?? "");
		expect(newAsset?.tier).toBe("2160p");
		expect(new URL(newAsset?.inputUrl ?? "").pathname).toContain("/source/");

		cloud.finish(newAsset?.id ?? "");
		const event = { type: "video.asset.ready", data: { id: newAsset?.id, passthrough: video.id } };
		expect((await app.request("/webhooks/mux", await signedWebhook(event), env)).status).toBe(200);
		const swapped = await videoRow(s, video.id);
		expect(swapped).toMatchObject({
			status: "ready",
			muxAssetId: newAsset?.id,
			muxPlaybackId: newAsset?.playbackId,
			muxInputRole: "source",
			resolutionTier: "2160p",
			pendingMuxAssetId: null,
			pendingResolutionTier: null,
		});
		expect(cloud.deletedAssets).toEqual([oldAsset]);
	});

	it("keeps playing the old asset when the reprocess errors", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "source");
		const oldAsset = (await processVideo(env, s.db, video.id))?.muxAssetId ?? "";
		cloud.finish(oldAsset);
		await reconcileMuxAssets(env, s.db);

		const pending = await reprocessVideo(env, s.db, video.id, "2160p");
		cloud.finish(pending.pendingMuxAssetId ?? "", "errored");
		// Not polled yet within 5 minutes: force the next poll.
		await s.db.update(videos).set({ muxLastPolledAt: null }).where(eq(videos.id, video.id)).run();
		await reconcileMuxAssets(env, s.db);
		const row = await videoRow(s, video.id);
		expect(row).toMatchObject({ status: "ready", muxAssetId: oldAsset, pendingMuxAssetId: null });
		expect(row.errorMessage).toMatch(/^Reprocessing failed/);
		expect(cloud.deletedAssets).toEqual([pending.pendingMuxAssetId]);
	});
});

describe("reprocess to 4K", () => {
	function reprocessTo(app: ReturnType<typeof testApp>, env: Env, videoId: string, tier: "1080p" | "2160p") {
		return app.request(
			`/api/videos/${videoId}/reprocess`,
			{
				method: "POST",
				body: JSON.stringify({ resolutionTier: tier }),
				headers: { "content-type": "application/json" },
			},
			env,
		);
	}

	/** A playing video ingested from `role`; Mux's fake stores every asset at 1920x1080. */
	async function playing(
		{ cloud, env, s }: Awaited<ReturnType<typeof setup>>,
		role: "source" | "proxy",
		opts: { tier?: "1080p" | "2160p"; inputSize?: { width: number; height: number } } = {},
	) {
		const video = await seedVideo(s, { resolutionTier: opts.tier ?? "1080p" });
		await seedReadyFile(s, video.id, role);
		const assetId = (await processVideo(env, s.db, video.id))?.muxAssetId ?? "";
		const asset = cloud.assets.get(assetId);
		if (!asset) throw new Error("no asset");
		asset.inputSize = opts.inputSize;
		cloud.finish(assetId);
		await reconcileMuxAssets(env, s.db);
		expect((await videoRow(s, video.id)).status).toBe("ready");
		return video;
	}

	it("rejects 4K when Mux saw the file to encode is 1080 lines or fewer", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		const landscape = await playing(ctx, "source", { inputSize: { width: 1920, height: 1080 } });
		const vertical = await playing(ctx, "source", { inputSize: { width: 1080, height: 1920 } });
		const proxyOnly = await playing(ctx, "proxy", { inputSize: { width: 1920, height: 1080 } });
		const assetsBefore = ctx.cloud.assets.size;

		for (const video of [landscape, vertical, proxyOnly]) {
			const res = await reprocessTo(app, ctx.env, video.id, "2160p");
			expect(res.status).toBe(409);
			expect(((await res.json()) as ApiError).error.code).toBe("source_not_4k");
			expect((await videoRow(ctx.s, video.id)).pendingMuxAssetId).toBeNull();
		}
		expect(ctx.cloud.assets.size).toBe(assetsBefore);
		// 1080p reprocessing is still allowed.
		expect((await reprocessTo(app, ctx.env, landscape.id, "1080p")).status).toBe(200);
	});

	it("allows 4K from a 4K source even though its 1080p asset is stored at 1080 lines", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		const video = await playing(ctx, "source", { inputSize: { width: 3840, height: 2160 } });
		expect(await videoRow(ctx.s, video.id)).toMatchObject({ width: 1920, height: 1080 });
		expect((await reprocessTo(app, ctx.env, video.id, "2160p")).status).toBe(200);
		expect((await videoRow(ctx.s, video.id)).pendingResolutionTier).toBe("2160p");
	});

	it("allows 4K when the playing asset came from the proxy and the source's size is unknown", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		const video = await playing(ctx, "proxy", { inputSize: { width: 1920, height: 1080 } });
		await seedReadyFile(ctx.s, video.id, "source");
		expect((await reprocessTo(app, ctx.env, video.id, "2160p")).status).toBe(200);
	});

	it("rejects 4K from a stored 1920x1080 source even when the playing asset came from the proxy", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		const video = await playing(ctx, "proxy");
		await seedReadyFile(ctx.s, video.id, "source", { width: 1920, height: 1080 });
		const assetsBefore = ctx.cloud.assets.size;
		const res = await reprocessTo(app, ctx.env, video.id, "2160p");
		expect(res.status).toBe(409);
		expect((await res.json()) as ApiError).toEqual({
			error: {
				code: "source_not_4k",
				message: "The original is 1920x1080, so 4K wouldn't look any sharper.",
			},
		});
		expect(ctx.cloud.assets.size).toBe(assetsBefore);
	});

	it("trusts the stored source size ahead of Mux's input-info", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		// Mux saw a 1080p input, but the uploader probed the original at 4K.
		const video = await seedVideo(ctx.s);
		await seedReadyFile(ctx.s, video.id, "source", { width: 3840, height: 2160 });
		const assetId = (await processVideo(ctx.env, ctx.s.db, video.id))?.muxAssetId ?? "";
		const asset = ctx.cloud.assets.get(assetId);
		if (!asset) throw new Error("no asset");
		asset.inputSize = { width: 1920, height: 1080 };
		ctx.cloud.finish(assetId);
		await reconcileMuxAssets(ctx.env, ctx.s.db);
		const inputInfoCalls = () => ctx.cloud.muxRequests.filter((r) => r.url.endsWith("/input-info")).length;
		const before = inputInfoCalls();
		expect((await reprocessTo(app, ctx.env, video.id, "2160p")).status).toBe(200);
		expect(inputInfoCalls()).toBe(before);
	});

	it("falls back to the stored size on a 2160p asset when input-info has no size", async () => {
		const ctx = await setup();
		const app = testApp(ctx.s.user);
		const video = await playing(ctx, "source", { tier: "2160p" });
		const res = await reprocessTo(app, ctx.env, video.id, "2160p");
		expect(res.status).toBe(409);
		expect(((await res.json()) as ApiError).error.code).toBe("source_not_4k");
	});
});

describe("cron", () => {
	it("polls only processing assets not polled within 5 minutes", async () => {
		const { cloud, env, s } = await setup();
		const video = await seedVideo(s);
		await seedReadyFile(s, video.id, "source");
		const assetId = (await processVideo(env, s.db, video.id))?.muxAssetId ?? "";

		await reconcileMuxAssets(env, s.db);
		const polledAt = (await videoRow(s, video.id)).muxLastPolledAt;
		expect(polledAt).not.toBeNull();
		const gets = () => cloud.muxRequests.filter((r) => r.method === "GET" && r.url.includes(assetId)).length;
		expect(gets()).toBe(1);

		cloud.finish(assetId);
		await reconcileMuxAssets(env, s.db);
		expect(gets()).toBe(1);
		expect((await videoRow(s, video.id)).status).toBe("processing");

		await reconcileMuxAssets(env, s.db, Date.now() + 5 * 60 * 1000 + 1);
		expect((await videoRow(s, video.id)).status).toBe("ready");
	});

	it("fails uploads with no progress for 24h and aborts their multipart upload", async () => {
		const { cloud, env, s } = await setup();
		const stale = await seedVideo(s);
		const fresh = await seedVideo(s);
		const now = Date.now();
		for (const [video, updatedAt] of [
			[stale, now - STALE_UPLOAD_MS - 1],
			[fresh, now - 60_000],
		] as const) {
			const key = `raw/${video.id}/source/a.mp4`;
			const { uploadId } = await startMultipart(env, key, "video/mp4");
			await s.db
				.insert(videoFiles)
				.values({
					videoId: video.id,
					role: "source",
					status: "uploading",
					key,
					uploadId,
					sizeBytes: 10,
					partSizeBytes: 10,
					partCount: 1,
					updatedAt,
				})
				.run();
		}
		const uploadIds = [...cloud.uploads.keys()];

		expect(await sweepStaleUploads(env, s.db, now)).toBe(1);
		expect(cloud.aborted).toEqual([uploadIds[0]]);
		const staleFile = await s.db.select().from(videoFiles).where(eq(videoFiles.videoId, stale.id)).get();
		expect(staleFile).toMatchObject({ status: "failed", uploadId: null });
		expect(await videoRow(s, stale.id)).toMatchObject({ status: "failed" });
		expect((await videoRow(s, fresh.id)).status).toBe("uploading");

		// Idempotent.
		expect(await sweepStaleUploads(env, s.db, now)).toBe(0);
	});

	it("leaves a playing video alone when its source upload goes stale", async () => {
		const { env, s } = await setup();
		const video = await seedVideo(s, { status: "ready", muxAssetId: "a", muxPlaybackId: "p" });
		await seedReadyFile(s, video.id, "proxy");
		await s.db
			.insert(videoFiles)
			.values({ videoId: video.id, role: "source", status: "uploading", updatedAt: 0 })
			.run();
		await sweepStaleUploads(env, s.db);
		expect((await videoRow(s, video.id)).status).toBe("ready");
	});
});

// The video provider's webhook (VideoProvider.verifyWebhook / parseWebhook).
// Signature-checked; bypasses Access. Mounted at /webhooks/mux, the URL Mux's
// webhook is configured with (apps/worker/app.ts).
// Adapted from pingdotgg/lawn (MIT): convex/http.ts and convex/muxActions.ts (processWebhook).

import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import { getDb } from "../db/client.ts";
import { videos } from "../db/schema.ts";
import type { AppEnv } from "../http.ts";
import { enqueueIndex } from "../media/index/runs.ts";
import { applyMuxAsset, signalVideoChanged } from "../media/process.ts";
import { VideoProviderError } from "../video/provider.ts";
import { videoProvider } from "../video/select.ts";

export const videoWebhookRoutes = new Hono<AppEnv>();

videoWebhookRoutes.post("/", async (c) => {
	const provider = videoProvider(c.env);
	const rawBody = await c.req.text();
	const verified = await provider.verifyWebhook(c.req.raw.headers, rawBody);
	if (!verified.ok) {
		console.warn(`${provider.id} webhook rejected`, verified.reason);
		return c.json({ error: { code: "invalid_signature", message: "Invalid signature." } }, 401);
	}

	const event = provider.parseWebhook(rawBody);
	if (!event) return c.json({ error: { code: "invalid_json", message: "Invalid payload." } }, 400);

	if (event.kind === "notice") {
		console.warn(event.message, event.assetId, event.passthrough);
		return c.json({ ok: true });
	}
	if (event.kind === "index") {
		// The video an index trigger is about: every id the event offers is tried against the current asset.
		const row =
			event.assetIds.length > 0
				? await getDb(c.env)
						.select({ id: videos.id })
						.from(videos)
						.where(inArray(videos.muxAssetId, event.assetIds))
						.get()
				: undefined;
		const videoId = row?.id ?? null;
		if (videoId) await enqueueIndex(c.env, videoId, event.reason);
		return c.json({ ok: true, ...(videoId ? {} : { ignored: "asset_not_found" }) });
	}
	if (event.kind === "ignored") return c.json({ ok: true, ignored: event.name });

	const db = getDb(c.env);
	try {
		// Read the asset back rather than trusting event order: retries and
		// out-of-order deliveries then converge on the provider's current state.
		const asset = await provider.getAsset(event.assetId);
		const result = await applyMuxAsset(c.env, db, asset, event.passthrough);
		if (result?.changed) await signalVideoChanged(c.env, db, result.video);
		// Playable (or a re-encode swapped in): index it for search. Duplicates are harmless.
		if (result?.video.status === "ready" && result.video.muxAssetId === asset.id) {
			await enqueueIndex(c.env, result.video.id, "asset_ready");
		}
		return c.json({ ok: true });
	} catch (error) {
		if (error instanceof VideoProviderError && error.status === 404) {
			// Asset deleted since (e.g. replaced by a reprocess); nothing to do.
			return c.json({ ok: true, ignored: "asset_not_found" });
		}
		console.error(`${provider.id} webhook processing failed`, event.name, event.assetId, error);
		// 5xx makes the provider retry.
		return c.json({ error: { code: "internal", message: "Webhook processing failed." } }, 500);
	}
});

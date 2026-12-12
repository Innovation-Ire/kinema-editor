// Mux webhook signature check, per https://www.mux.com/docs/core/verify-webhook-signatures:
// header `mux-signature: t=<unix seconds>,v1=<hex hmac>`, HMAC-SHA256 over
// `${t}.${rawBody}` with the webhook signing secret, 5-minute tolerance. Also
// maps a Mux event to a provider-neutral VideoWebhookEvent.
// Adapted from pingdotgg/lawn (MIT): convex/http.ts and convex/muxActions.ts (processWebhook).
import type { VideoWebhookEvent, WebhookVerifyResult } from "../video/provider.ts";

export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
	if (hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) return null;
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

export function parseMuxSignatureHeader(header: string): { timestamp: number; signatures: string[] } | null {
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const item of header.split(",")) {
		const eq = item.indexOf("=");
		if (eq <= 0) continue;
		const name = item.slice(0, eq).trim();
		const value = item.slice(eq + 1).trim();
		if (name === "t" && /^\d+$/.test(value)) timestamp = Number(value);
		else if (name === "v1" && value) signatures.push(value);
	}
	return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures };
}

/**
 * Verifies `mux-signature`. Rejects when the secret is unset. The comparison is
 * constant-time: WebCrypto's HMAC `verify` compares the MAC internally.
 */
export async function verifyMuxSignature(
	secret: string | undefined,
	header: string | null | undefined,
	rawBody: string,
	nowMs = Date.now(),
): Promise<WebhookVerifyResult> {
	if (!secret) return { ok: false, reason: "no_secret" };
	if (!header) return { ok: false, reason: "missing_header" };
	const parsed = parseMuxSignatureHeader(header);
	if (!parsed) return { ok: false, reason: "malformed_header" };
	if (Math.abs(nowMs / 1000 - parsed.timestamp) > WEBHOOK_TOLERANCE_SECONDS)
		return { ok: false, reason: "stale" };

	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const payload = encoder.encode(`${parsed.timestamp}.${rawBody}`);
	for (const signature of parsed.signatures) {
		const bytes = hexToBytes(signature);
		if (bytes && (await crypto.subtle.verify("HMAC", key, bytes, payload))) return { ok: true };
	}
	return { ok: false, reason: "bad_signature" };
}

type MuxEvent = {
	type?: unknown;
	object?: { type?: unknown; id?: unknown };
	data?: { id?: unknown; passthrough?: unknown; asset_id?: unknown; type?: unknown };
};

/** Media index triggers: shot detection finished, or a text track (captions) became ready. */
const INDEX_TRIGGERS: Record<string, "shots_ready" | "transcript_ready"> = {
	"video.asset.shots.ready": "shots_ready",
	"video.asset.track.ready": "transcript_ready",
};

/** A Mux webhook body as a VideoWebhookEvent; null when it isn't a JSON object. */
export function parseMuxWebhook(rawBody: string): VideoWebhookEvent | null {
	let event: MuxEvent;
	try {
		event = JSON.parse(rawBody) as MuxEvent;
	} catch {
		return null;
	}
	if (event === null || typeof event !== "object") return null;
	const name = typeof event.type === "string" ? event.type : "unknown";
	const assetId = typeof event.data?.id === "string" ? event.data.id : null;
	const passthrough = typeof event.data?.passthrough === "string" ? event.data.passthrough : null;

	if (name === "video.asset.non_standard_input_detected") {
		// Expected for camera originals (4:2:2 10-bit) and ProRes; Mux still processes them.
		return { name, kind: "notice", message: "mux non-standard input", assetId, passthrough };
	}
	const reason = INDEX_TRIGGERS[name];
	if (reason) {
		// Only text tracks matter for the transcript; audio and video tracks are ignored.
		if (name === "video.asset.track.ready" && event.data?.type !== undefined && event.data.type !== "text") {
			return { name, kind: "ignored" };
		}
		// Track events carry the track in `data` (its `asset_id` names the asset);
		// shots events may carry the asset or the shots job, so every id is offered.
		const ids = [event.data?.asset_id, event.object?.id, event.data?.id].filter(
			(v): v is string => typeof v === "string" && v.length > 0,
		);
		return { name, kind: "index", reason, assetIds: [...new Set(ids)] };
	}
	if ((name !== "video.asset.ready" && name !== "video.asset.errored") || !assetId) {
		return { name, kind: "ignored" };
	}
	return { name, kind: "asset", assetId, passthrough };
}

// Verifies the Worker's signed playback tokens (apps/worker/mux/tokens.ts): RS256
// JWTs with the signing key id in the `kid` header, `aud` v (video) / t
// (thumbnail) / s (storyboard), `sub` = the playback id and `exp` in epoch
// seconds. Playback modifiers (`time`, `width`, `max_resolution`) are claims.
import { createPublicKey, type KeyObject, verify } from "node:crypto";

export type PlaybackAudience = "v" | "t" | "s";

export type PlaybackClaims = Record<string, unknown> & { sub: string; exp: number };

export type TokenCheck =
	| { ok: true; claims: PlaybackClaims }
	| {
			ok: false;
			reason:
				| "missing"
				| "malformed"
				| "algorithm"
				| "kid"
				| "signature"
				| "audience"
				| "subject"
				| "expired";
	  };

export type TokenKey = { kid: string; publicKey: KeyObject };

export function tokenKey(signingKey: { kid: string; publicKeyPem: string }): TokenKey {
	return { kid: signingKey.kid, publicKey: createPublicKey(signingKey.publicKeyPem) };
}

function decodeJson(part: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function verifyPlaybackToken(
	token: string | null | undefined,
	key: TokenKey,
	expected: { aud: PlaybackAudience; playbackId: string },
	nowMs = Date.now(),
): TokenCheck {
	if (!token) return { ok: false, reason: "missing" };
	const parts = token.split(".");
	if (parts.length !== 3) return { ok: false, reason: "malformed" };
	const [rawHeader = "", rawPayload = "", rawSignature = ""] = parts;
	const header = decodeJson(rawHeader);
	const payload = decodeJson(rawPayload);
	if (!header || !payload) return { ok: false, reason: "malformed" };
	if (header.alg !== "RS256") return { ok: false, reason: "algorithm" };
	if (header.kid !== key.kid) return { ok: false, reason: "kid" };
	const signed = verify(
		"sha256",
		Buffer.from(`${rawHeader}.${rawPayload}`),
		key.publicKey,
		Buffer.from(rawSignature, "base64url"),
	);
	if (!signed) return { ok: false, reason: "signature" };
	const aud = payload.aud;
	if (!(aud === expected.aud || (Array.isArray(aud) && aud.includes(expected.aud)))) {
		return { ok: false, reason: "audience" };
	}
	if (payload.sub !== expected.playbackId) return { ok: false, reason: "subject" };
	const exp = payload.exp;
	if (typeof exp !== "number" || exp * 1000 <= nowMs) return { ok: false, reason: "expired" };
	return { ok: true, claims: payload as PlaybackClaims };
}

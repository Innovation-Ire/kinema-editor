// Signed playback tokens (RS256 JWTs with the Mux signing key), and the signed
// image.mux.com / stream.mux.com URLs built from them. Used through the
// VideoProvider in apps/worker/mux/provider.ts.
//
// Claims per https://www.mux.com/docs/guides/secure-video-playback: `sub` is the
// playback id, `aud` is v (video) / t (thumbnail) / s (storyboard), `exp` in
// epoch seconds, `kid` header is the signing key id. Playback modifiers such as
// `max_resolution` must be claims in the token for signed playback IDs; Mux
// ignores them as URL params (guides/modify-playback-behavior).
import { SignJWT } from "jose";
import type { MuxPlaybackSession } from "#shared/contract.ts";
import type { SignedFrame, SignedStoryboard } from "../video/provider.ts";

/** Long enough for a 50-minute clip plus a long review session. */
export const PLAYBACK_TOKEN_TTL_SECONDS = 6 * 60 * 60;

let cachedKey: { source: string; key: Promise<CryptoKey> } | null = null;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64.replace(/\s+/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function derLength(length: number): number[] {
	if (length < 0x80) return [length];
	const bytes: number[] = [];
	for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
	return [0x80 | bytes.length, ...bytes];
}

function derSequence(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const length = parts.reduce((sum, p) => sum + p.length, 0);
	const header = [0x30, ...derLength(length)];
	const out = new Uint8Array(header.length + length);
	out.set(header, 0);
	let offset = header.length;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** Wraps a PKCS#1 RSAPrivateKey (what Mux hands out) in a PKCS#8 PrivateKeyInfo for WebCrypto. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
	const version = Uint8Array.of(0x02, 0x01, 0x00);
	// AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL }
	const algorithm = Uint8Array.of(
		0x30,
		0x0d,
		0x06,
		0x09,
		0x2a,
		0x86,
		0x48,
		0x86,
		0xf7,
		0x0d,
		0x01,
		0x01,
		0x01,
		0x05,
		0x00,
	);
	const octetHeader = [0x04, ...derLength(pkcs1.length)];
	const octet = new Uint8Array(octetHeader.length + pkcs1.length);
	octet.set(octetHeader, 0);
	octet.set(pkcs1, octetHeader.length);
	return derSequence(version, algorithm, octet);
}

/** Accepts the base64-encoded PEM Mux documents, or a raw PEM (with real or `\n` newlines). */
export function privateKeyDer(secret: string): Uint8Array<ArrayBuffer> {
	const trimmed = secret.trim();
	const pem = trimmed.includes("-----BEGIN")
		? trimmed.replace(/\\n/g, "\n")
		: new TextDecoder().decode(base64ToBytes(trimmed));
	const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (?:RSA )?PRIVATE KEY-----/.exec(pem);
	if (!match?.[2]) throw new Error("MUX_PRIVATE_KEY is not a PEM private key.");
	const der = base64ToBytes(match[2]);
	return match[1] ? pkcs1ToPkcs8(der) : der;
}

function signingKey(env: Env): Promise<CryptoKey> {
	const source = env.MUX_PRIVATE_KEY;
	if (!source || !env.MUX_SIGNING_KEY) throw new Error("MUX_SIGNING_KEY and MUX_PRIVATE_KEY must be set.");
	if (cachedKey?.source !== source) {
		const key = crypto.subtle.importKey(
			"pkcs8",
			privateKeyDer(source),
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["sign"],
		);
		cachedKey = { source, key };
		// Don't cache a failed import.
		key.catch(() => {
			if (cachedKey?.key === key) cachedKey = null;
		});
	}
	return cachedKey.key;
}

async function sign(
	env: Env,
	key: CryptoKey,
	playbackId: string,
	aud: "v" | "t" | "s",
	exp: number,
	extra: Record<string, string | number> = {},
): Promise<string> {
	return await new SignJWT({ ...extra, aud })
		.setProtectedHeader({ alg: "RS256", kid: env.MUX_SIGNING_KEY, typ: "JWT" })
		.setSubject(playbackId)
		.setExpirationTime(exp)
		.sign(key);
}

export async function createPlaybackSession(
	env: Env,
	playbackId: string,
	maxResolution: "1080p" | "2160p",
): Promise<MuxPlaybackSession> {
	const key = await signingKey(env);
	const exp = Math.floor(Date.now() / 1000) + PLAYBACK_TOKEN_TTL_SECONDS;
	const [playbackToken, thumbnailToken, storyboardToken] = await Promise.all([
		sign(env, key, playbackId, "v", exp, { max_resolution: maxResolution }),
		sign(env, key, playbackId, "t", exp),
		sign(env, key, playbackId, "s", exp),
	]);
	return { playbackId, playbackToken, thumbnailToken, storyboardToken, maxResolution, expiresAt: exp * 1000 };
}

// ---------------------------------------------------------------------------
// Agent-facing media URLs. Same signing key and TTL as playback sessions.

const IMAGE_HOST = "https://image.mux.com";
const STREAM_HOST = "https://stream.mux.com";

function tokenExpiry(): number {
	return Math.floor(Date.now() / 1000) + PLAYBACK_TOKEN_TTL_SECONDS;
}

/**
 * Signed thumbnail URLs (aud `t`), one per requested frame. For a signed
 * playback id Mux reads thumbnail options from the JWT claims, not the query
 * string, so `time` and `width` go inside each token and the URL carries only
 * `token`.
 */
export async function signFrameUrls(
	env: Env,
	playbackId: string,
	frames: readonly { timeSeconds: number; width: number }[],
): Promise<SignedFrame[]> {
	const key = await signingKey(env);
	const exp = tokenExpiry();
	return await Promise.all(
		frames.map(async ({ timeSeconds, width }) => {
			const token = await sign(env, key, playbackId, "t", exp, { time: timeSeconds, width });
			return {
				url: `${IMAGE_HOST}/${encodeURIComponent(playbackId)}/thumbnail.jpg?token=${token}`,
				timeSeconds,
				expiresAt: exp * 1000,
			};
		}),
	);
}

/** Storyboard sprite and its WebVTT tile map; both take the storyboard token (aud `s`). */
export async function signStoryboardUrls(env: Env, playbackId: string): Promise<SignedStoryboard> {
	const key = await signingKey(env);
	const exp = tokenExpiry();
	const token = await sign(env, key, playbackId, "s", exp);
	const base = `${IMAGE_HOST}/${encodeURIComponent(playbackId)}`;
	return {
		imageUrl: `${base}/storyboard.jpg?token=${token}`,
		vttUrl: `${base}/storyboard.vtt?token=${token}`,
		expiresAt: exp * 1000,
	};
}

/**
 * A text track's WebVTT (`.vtt`) or plain transcript (`.txt`). Signed text
 * tracks take a token with the video audience (`v`).
 */
export async function signTextTrackUrl(
	env: Env,
	playbackId: string,
	trackId: string,
	ext: "vtt" | "txt",
): Promise<string> {
	const key = await signingKey(env);
	const token = await sign(env, key, playbackId, "v", tokenExpiry());
	return `${STREAM_HOST}/${encodeURIComponent(playbackId)}/text/${encodeURIComponent(trackId)}.${ext}?token=${token}`;
}

/**
 * A static MP4 rendition (a clip's, or a conform proxy):
 * stream.mux.com/{playbackId}/{name}, signed with the video audience (`v`)
 * like the video it belongs to, valid until `expiresAt` (epoch ms).
 */
export async function signRenditionUrl(
	env: Env,
	playbackId: string,
	renditionName: string,
	expiresAt: number,
): Promise<string> {
	const key = await signingKey(env);
	const token = await sign(env, key, playbackId, "v", Math.floor(expiresAt / 1000));
	return `${STREAM_HOST}/${encodeURIComponent(playbackId)}/${encodeURIComponent(renditionName)}?token=${token}`;
}

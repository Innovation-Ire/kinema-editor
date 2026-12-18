import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadResponse, PlaybackSession } from "#shared/contract.ts";
import { clampMaxResolution } from "../api/playback.ts";
import { getDb } from "../db/client.ts";
import { videoFiles } from "../db/schema.ts";
import { createPlaybackSession, PLAYBACK_TOKEN_TTL_SECONDS } from "../mux/tokens.ts";
import { resetTables, seedFolder, seedVideo, setup, VIEWER } from "./api-helpers.ts";
import { FakeCloud, makeEnv, mediaApi, seedKey, withKey } from "./media-fixtures.ts";

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}

/** Reads a DER length at `offset`; returns [length, headerBytes]. */
function derLen(der: Uint8Array, offset: number): [number, number] {
	const first = der[offset] ?? 0;
	if (first < 0x80) return [first, 1];
	const n = first & 0x7f;
	let len = 0;
	for (let i = 1; i <= n; i++) len = (len << 8) | (der[offset + i] ?? 0);
	return [len, 1 + n];
}

/** PKCS#8 PrivateKeyInfo -> inner PKCS#1 RSAPrivateKey (the format Mux hands out). */
function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
	let offset = 1 + derLen(pkcs8, 1)[1]; // outer SEQUENCE
	offset += 3; // INTEGER 0
	offset += 1 + derLen(pkcs8, offset + 1)[1] + (pkcs8[offset + 1] ?? 0); // AlgorithmIdentifier
	const [len, hdr] = derLen(pkcs8, offset + 1); // OCTET STRING
	return pkcs8.slice(offset + 1 + hdr, offset + 1 + hdr + len);
}

function pem(label: string, der: Uint8Array): string {
	const body =
		toBase64(der)
			.match(/.{1,64}/g)
			?.join("\n") ?? "";
	return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

let publicKey: CryptoKey;
let muxStylePrivateKey: string;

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
	// Mux's MUX_PRIVATE_KEY: base64 of a PKCS#1 "RSA PRIVATE KEY" PEM.
	muxStylePrivateKey = btoa(pem("RSA PRIVATE KEY", pkcs8ToPkcs1(pkcs8)));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("createPlaybackSession", () => {
	it("signs RS256 tokens for v/t/s with kid, sub, exp and max_resolution on the video token", async () => {
		const env = makeEnv({ MUX_PRIVATE_KEY: muxStylePrivateKey, MUX_SIGNING_KEY: "kid-123" });
		const before = Math.floor(Date.now() / 1000);
		const session = await createPlaybackSession(env, "pb-1", "2160p");
		expect(session.playbackId).toBe("pb-1");
		expect(session.maxResolution).toBe("2160p");

		const header = decodeProtectedHeader(session.playbackToken);
		expect(header).toMatchObject({ alg: "RS256", kid: "kid-123" });

		const video = await jwtVerify(session.playbackToken, publicKey, { audience: "v", subject: "pb-1" });
		expect(video.payload.max_resolution).toBe("2160p");
		expect(video.payload.exp).toBeGreaterThanOrEqual(before + PLAYBACK_TOKEN_TTL_SECONDS);
		expect(session.expiresAt).toBe((video.payload.exp ?? 0) * 1000);

		const thumb = await jwtVerify(session.thumbnailToken, publicKey, { audience: "t", subject: "pb-1" });
		expect(thumb.payload.max_resolution).toBeUndefined();
		await jwtVerify(session.storyboardToken, publicKey, { audience: "s", subject: "pb-1" });
	});

	it("accepts a raw PEM too", async () => {
		const raw = atob(muxStylePrivateKey).replace(/\n/g, "\\n");
		const session = await createPlaybackSession(makeEnv({ MUX_PRIVATE_KEY: raw }), "pb-2", "1080p");
		const video = await jwtVerify(session.playbackToken, publicKey, { audience: "v" });
		expect(video.payload.max_resolution).toBe("1080p");
	});
});

describe("playback and download routes", () => {
	beforeEach(async () => {
		await resetTables();
	});

	it("clamps 2160p to 1080p for 1080p-tier videos", () => {
		expect(clampMaxResolution("2160p", "1080p")).toBe("1080p");
		expect(clampMaxResolution("2160p", "2160p")).toBe("2160p");
		expect(clampMaxResolution("1080p", "2160p")).toBe("1080p");
	});

	it("returns a session for a ready video and 409 before that", async () => {
		const api = mediaApi({ MUX_PRIVATE_KEY: muxStylePrivateKey });
		const { team } = await setup();
		const folderId = await seedFolder(team.id, "Shoot");
		const ready = await seedVideo(folderId, { muxPlaybackId: "pb-9", muxAssetId: "asset-9" });
		const session = await api.json<PlaybackSession>(`/api/videos/${ready}/playback?maxResolution=2160p`, {
			as: VIEWER,
		});
		expect(session.maxResolution).toBe("1080p");
		if (session.provider === "local") throw new Error("Expected signed Mux playback");
		const video = await jwtVerify(session.playbackToken, publicKey, { audience: "v", subject: "pb-9" });
		expect(video.payload.max_resolution).toBe("1080p");
		expect(session.expiresAt).toBe((video.payload.exp ?? 0) * 1000);

		const processing = await seedVideo(folderId, { status: "processing" });
		expect((await api.call(`/api/videos/${processing}/playback`, { as: VIEWER })).status).toBe(409);
		const bad = await api.call(`/api/videos/${ready}/playback?maxResolution=720p`, { as: VIEWER });
		expect(bad.status).toBe(400);
		expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_query");
	});

	it("downloads either file by role, with an attachment filename and expiry", async () => {
		const cloud = new FakeCloud();
		cloud.install();
		const api = mediaApi();
		const { team } = await setup();
		const folderId = await seedFolder(team.id, "Shoot");
		const videoId = await seedVideo(folderId, { muxPlaybackId: "pb" });
		const ready = (role: "source" | "proxy", filename: string) =>
			getDb(env)
				.update(videoFiles)
				.set({ status: "ready", key: `cuts/${videoId}/${role}/${filename}`, filename, sizeBytes: 1000 })
				.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)));

		await ready("proxy", "proxy.mp4");
		const before = Date.now();
		const proxy = await api.json<DownloadResponse>(`/api/videos/${videoId}/files/proxy/download`, {
			as: VIEWER,
		});
		expect(proxy.filename).toBe("proxy.mp4");
		expect(new URL(proxy.url).pathname).toContain(`/${videoId}/proxy/`);
		expect(proxy.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
		expect(proxy.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);

		const missing = await api.call(`/api/videos/${videoId}/files/source/download`, { as: VIEWER });
		expect(missing.status).toBe(409);
		expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("not_ready");

		await ready("source", "C0143.MP4");
		const source = await api.json<DownloadResponse>(`/api/videos/${videoId}/files/source/download`, {
			as: VIEWER,
		});
		expect(source.filename).toBe("C0143.MP4");
		const url = new URL(source.url);
		expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
		expect(url.searchParams.get("response-content-disposition")).toContain('filename="C0143.MP4"');

		expect((await api.call(`/api/videos/${videoId}/files/master/download`)).status).toBe(404);
		// Presigning is local: no network calls.
		expect(cloud.r2Requests).toHaveLength(0);
	});

	it("needs media:download for downloads and media:read for playback", async () => {
		const api = mediaApi({ MUX_PRIVATE_KEY: muxStylePrivateKey });
		const { team } = await setup();
		const folderId = await seedFolder(team.id, "Shoot");
		const videoId = await seedVideo(folderId, { muxPlaybackId: "pb", muxAssetId: "a" });
		const reader = await seedKey(VIEWER, ["media:read"]);
		expect((await api.call(`/api/videos/${videoId}/playback`, withKey(reader))).status).toBe(200);
		const download = await api.call(`/api/videos/${videoId}/files/source/download`, withKey(reader));
		expect(download.status).toBe(403);
	});
});

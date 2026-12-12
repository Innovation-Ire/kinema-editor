// The Mux emulator end to end on tiny lavfi fixtures: asset lifecycle and
// webhooks (checked with the Worker's own verifier), input-info, signed
// thumbnails and storyboards, playback (direct and HLS), text tracks and
// persistence across restarts. Needs ffmpeg/ffprobe on PATH; skipped without.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyMuxSignature } from "../../worker/mux/webhook-verify.ts";
import { MuxEmulator, type MuxEmulatorOptions } from "../src/host/mux/emulator.ts";
import type { ToolPaths } from "../src/host/types.ts";

function which(name: string): string | null {
	try {
		return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim() || null;
	} catch {
		return null;
	}
}

const tools: ToolPaths = { ffmpeg: which("ffmpeg"), ffprobe: which("ffprobe"), whisper: null };
const hasFfmpeg = !!tools.ffmpeg && !!tools.ffprobe;
const whisperPath = which("whisper");
const whisperModelCached = (() => {
	try {
		return readdirSync(join(homedir(), ".cache", "whisper")).some((f) => f.endsWith(".pt"));
	} catch {
		return false;
	}
})();

const KID = "test-kid";
const SECRET = "whsec-test";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

// Signed the way apps/worker/mux/tokens.ts does (jose SignJWT: RS256, kid + typ header, aud/sub/exp claims).
function signToken(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = KID): string {
	const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
	const data = `${enc({ alg: "RS256", kid, typ: "JWT" })}.${enc(claims)}`;
	return `${data}.${sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}

function token(playbackId: string, aud: "v" | "t" | "s", extra: Record<string, unknown> = {}): string {
	return signToken({ ...extra, aud, sub: playbackId, exp: Math.floor(Date.now() / 1000) + 3600 });
}

async function waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 15_000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}

let root: string;
const fixtures: Record<string, string> = {};

type Delivered = {
	body: { type: string; data: { id: string; passthrough?: string; status: string } };
	ok: boolean;
};

function harness(dataDir: string, overrides: Partial<MuxEmulatorOptions> = {}) {
	const webhooks: Delivered[] = [];
	const logs: { level: string; message: string; extra?: unknown }[] = [];
	const emulator = new MuxEmulator({
		dataDir,
		tools,
		signingKey: { kid: KID, publicKeyPem },
		webhookSecret: SECRET,
		minReadyDelayMs: 0,
		webhookRetryDelaysMs: [0, 50, 50],
		async resolveInput(url) {
			const name = new URL(url).pathname.slice(1);
			const path = fixtures[name];
			return path ? { path, sizeBytes: statSync(path).size } : null;
		},
		async deliverWebhook(request) {
			expect(request.method).toBe("POST");
			expect(new URL(request.url).pathname).toBe("/webhooks/mux");
			const raw = await request.text();
			const verified = await verifyMuxSignature(SECRET, request.headers.get("mux-signature"), raw);
			webhooks.push({ body: JSON.parse(raw), ok: verified.ok });
			return new Response(JSON.stringify({ ok: true }), { status: verified.ok ? 200 : 401 });
		},
		log: (level, message, extra) => logs.push({ level, message, extra }),
		...overrides,
	});
	const api = (method: string, path: string, body?: unknown) =>
		emulator.handleApi(
			new Request(`https://api.mux.com/video/v1${path}`, {
				method,
				headers: { Authorization: `Basic ${btoa("id:secret")}`, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	const create = async (name: string, passthrough = `video-${name}`) => {
		const res = await api("POST", "/assets", {
			inputs: [
				{
					url: `https://kinema-bucket.r2.local/${name}?X-Amz-Signature=abc`,
					generated_subtitles: [{ language_code: "en", name: "English (generated)" }],
				},
			],
			playback_policies: ["signed"],
			video_quality: "basic",
			max_resolution_tier: "1080p",
			passthrough,
			generate_shots: true,
		});
		expect(res.status).toBe(201);
		const { data } = (await res.json()) as {
			data: {
				id: string;
				status: string;
				passthrough: string;
				playback_ids: { id: string; policy: string }[];
			};
		};
		return data;
	};
	const settled = (id: string) =>
		waitFor(() => webhooks.find((w) => w.body.data.id === id && w.body.type !== "video.asset.created"));
	return { emulator, webhooks, logs, api, create, settled };
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "kinema-mux-"));
	if (!hasFfmpeg || !tools.ffmpeg) return;
	const ff = (args: string[]) =>
		execFileSync(tools.ffmpeg as string, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
			stdio: "ignore",
		});
	const src = "testsrc2=size=320x240:rate=25";
	const tone = "sine=frequency=440:sample_rate=48000";
	fixtures["h264.mp4"] = join(root, "h264.mp4");
	ff(
		[
			"-f",
			"lavfi",
			"-i",
			src,
			"-f",
			"lavfi",
			"-i",
			tone,
			"-t",
			"2",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
		].concat(["-c:a", "aac", "-shortest", fixtures["h264.mp4"]]),
	);
	fixtures["prores.mov"] = join(root, "prores.mov");
	ff(["-f", "lavfi", "-i", src, "-t", "1", "-c:v", "prores_ks", "-profile:v", "2", fixtures["prores.mov"]]);
	fixtures["pcm.mov"] = join(root, "pcm.mov");
	ff(
		[
			"-f",
			"lavfi",
			"-i",
			src,
			"-f",
			"lavfi",
			"-i",
			tone,
			"-t",
			"2",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
		].concat(["-c:a", "pcm_s16le", "-shortest", fixtures["pcm.mov"]]),
	);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!hasFfmpeg)("MuxEmulator", () => {
	it("creates an asset, delivers a verifiable ready webhook, and reads back ready", async () => {
		const h = harness(join(root, "lifecycle"));
		try {
			const created = await h.create("h264.mp4");
			expect(created.status).toBe("preparing");
			expect(created.passthrough).toBe("video-h264.mp4");
			expect(created.playback_ids).toEqual([{ id: expect.any(String), policy: "signed" }]);

			const hook = await h.settled(created.id);
			expect(hook.ok).toBe(true);
			expect(hook.body.type).toBe("video.asset.ready");
			expect(hook.body.data).toMatchObject({
				id: created.id,
				passthrough: "video-h264.mp4",
				status: "ready",
			});

			const res = await h.api("GET", `/assets/${created.id}`);
			const { data } = (await res.json()) as {
				data: Record<string, unknown> & { tracks: Record<string, unknown>[] };
			};
			expect(data.status).toBe("ready");
			expect(data.duration).toBeCloseTo(2, 1);
			expect(data.tracks).toEqual([
				expect.objectContaining({ type: "video", max_width: 320, max_height: 240, max_frame_rate: 25 }),
				expect.objectContaining({ type: "audio", primary: true, max_channels: 1 }),
			]);

			const info = await h.api("GET", `/assets/${created.id}/input-info`);
			const body = (await info.json()) as {
				data: { file: { container_format: string; tracks: Record<string, unknown>[] } }[];
			};
			expect(body.data[0]?.file.container_format).toContain("mp4");
			expect(body.data[0]?.file.tracks).toEqual([
				expect.objectContaining({ type: "video", encoding: "h264", width: 320, height: 240, frame_rate: 25 }),
				expect.objectContaining({ type: "audio", encoding: "aac", channels: 1, sample_rate: 48000 }),
			]);
		} finally {
			await h.emulator.close();
		}
	});

	it("errors assets whose input is missing or unreadable, and answers Mux-style 404s", async () => {
		const h = harness(join(root, "errors"));
		const noProbe = harness(join(root, "errors-noprobe"), { tools: { ...tools, ffprobe: null } });
		try {
			const missing = await h.create("nope.mov");
			const hook = await h.settled(missing.id);
			expect(hook.body).toMatchObject({ type: "video.asset.errored", data: { status: "errored" } });
			const res = await h.api("GET", `/assets/${missing.id}`);
			expect(((await res.json()) as { data: unknown }).data).toMatchObject({
				status: "errored",
				errors: { type: "invalid_input", messages: ["The input file could not be found."] },
			});

			const unprobed = await noProbe.create("h264.mp4");
			await noProbe.settled(unprobed.id);
			const asset = (await (await noProbe.api("GET", `/assets/${unprobed.id}`)).json()) as {
				data: { errors: { messages: string[] } };
			};
			expect(asset.data.errors.messages[0]).toMatch(/ffprobe isn't installed/);

			const notFound = await h.api("GET", "/assets/doesnotexist");
			expect(notFound.status).toBe(404);
			expect(await notFound.json()).toEqual({ error: { type: "not_found", messages: ["Asset not found."] } });
		} finally {
			await h.emulator.close();
			await noProbe.emulator.close();
		}
	});

	it("serves thumbnails and storyboards only for valid tokens", async () => {
		const h = harness(join(root, "images"));
		try {
			const created = await h.create("h264.mp4");
			await h.settled(created.id);
			const pid = created.playback_ids[0]?.id ?? "";
			const image = (path: string) =>
				h.emulator.handleImage(new Request(`https://image.mux.com${path}`), path.split("?")[0] ?? "");

			const thumb = await image(`/${pid}/thumbnail.jpg?token=${token(pid, "t", { time: 1, width: 160 })}`);
			expect(thumb.status).toBe(200);
			expect(thumb.headers.get("content-type")).toBe("image/jpeg");
			const bytes = new Uint8Array(await thumb.arrayBuffer());
			expect([...bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
			// Cached on disk by (asset, time, width).
			expect(
				(await image(`/${pid}/thumbnail.jpg?token=${token(pid, "t", { time: 1, width: 160 })}`)).status,
			).toBe(200);

			const png = await image(`/${pid}/thumbnail.png?token=${token(pid, "t")}&time=0.5`);
			expect([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

			const expired = signToken({ aud: "t", sub: pid, exp: Math.floor(Date.now() / 1000) - 10 });
			const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
			for (const bad of [
				"",
				`?token=${expired}`,
				`?token=${token(pid, "v")}`,
				`?token=${token("someone-else", "t")}`,
				`?token=${signToken({ aud: "t", sub: pid, exp: Math.floor(Date.now() / 1000) + 60 }, otherKey)}`,
				`?token=${signToken({ aud: "t", sub: pid, exp: Math.floor(Date.now() / 1000) + 60 }, privateKey, "old-kid")}`,
			]) {
				expect((await image(`/${pid}/thumbnail.jpg${bad}`)).status).toBe(403);
			}

			// Behind the local host's prefix; the VTT points at the sprite with the same token.
			const sb = token(pid, "s");
			const vttPath = `/${pid}/storyboard.vtt`;
			const vttRes = await h.emulator.handleImage(
				new Request(`http://127.0.0.1:4321/_mux/image${vttPath}?token=${sb}&format=webp`),
				vttPath,
			);
			expect(vttRes.headers.get("content-type")).toContain("text/vtt");
			const vtt = await vttRes.text();
			expect(vtt).toBe(
				"WEBVTT\n\n" +
					`00:00:00.000 --> 00:00:01.000\nhttp://127.0.0.1:4321/_mux/image/${pid}/storyboard.jpg?token=${sb}#xywh=0,0,256,192\n\n` +
					`00:00:01.000 --> 00:00:02.000\nhttp://127.0.0.1:4321/_mux/image/${pid}/storyboard.jpg?token=${sb}#xywh=256,0,256,192\n`,
			);
			const sprite = await image(`/${pid}/storyboard.jpg?token=${sb}`);
			expect(sprite.status).toBe(200);
			expect([...new Uint8Array(await sprite.arrayBuffer()).slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
			expect((await image(`/${pid}/storyboard.jpg?token=${token(pid, "t")}`)).status).toBe(403);
		} finally {
			await h.emulator.close();
		}
	});

	it("plays H.264+AAC directly, serves a stream-copy playlist and a ranged source", async () => {
		const h = harness(join(root, "direct"));
		try {
			const created = await h.create("h264.mp4");
			await h.settled(created.id);
			const pid = created.playback_ids[0]?.id ?? "";
			expect(await h.emulator.playback(pid)).toEqual({
				mode: "direct",
				path: fixtures["h264.mp4"],
				mimeType: "video/mp4",
			});
			expect(await h.emulator.playback("unknown")).toBeNull();

			const v = token(pid, "v");
			const res = await h.emulator.handleStream(
				new Request(`http://127.0.0.1:4321/_mux/stream/${pid}.m3u8?token=${v}`),
				`/${pid}.m3u8`,
			);
			// hls.js can't play a bare MP4: the playlist is a stream-copy HLS of the file.
			expect(res.status).toBe(200);
			const playlist = await res.text();
			expect(playlist).toContain("#EXTM3U");
			expect(playlist).toContain(`http://127.0.0.1:4321/_mux/stream/${pid}/hls/`);
			const location = `http://127.0.0.1:4321/_mux/stream/${pid}/source?token=${v}`;

			const size = statSync(fixtures["h264.mp4"] ?? "").size;
			const source = (range?: string) =>
				h.emulator.handleStream(
					new Request(location, { headers: range ? { Range: range } : {} }),
					`/${pid}/source`,
				);
			const full = await source();
			expect(full.status).toBe(200);
			expect(full.headers.get("accept-ranges")).toBe("bytes");
			expect((await full.arrayBuffer()).byteLength).toBe(size);
			const part = await source("bytes=4-11");
			expect(part.status).toBe(206);
			expect(part.headers.get("content-range")).toBe(`bytes 4-11/${size}`);
			expect(Buffer.from(await part.arrayBuffer())).toEqual(
				readFileSync(fixtures["h264.mp4"] ?? "").subarray(4, 12),
			);
			const tail = await source("bytes=-10");
			expect(tail.headers.get("content-range")).toBe(`bytes ${size - 10}-${size - 1}/${size}`);
			await tail.arrayBuffer();
			expect((await source(`bytes=${size}-`)).status).toBe(416);
			expect(
				(
					await h.emulator.handleStream(
						new Request(`${location.split("?")[0]}?token=${token(pid, "t")}`),
						`/${pid}/source`,
					)
				).status,
			).toBe(403);
		} finally {
			await h.emulator.close();
		}
	});

	it("makes an HLS review copy for ProRes and serves a rewritten playlist", async () => {
		const h = harness(join(root, "prores"));
		try {
			const created = await h.create("prores.mov");
			await h.settled(created.id);
			const pid = created.playback_ids[0]?.id ?? "";
			const info = (await (await h.api("GET", `/assets/${created.id}/input-info`)).json()) as {
				data: { file: { tracks: { encoding: string }[] } }[];
			};
			expect(info.data[0]?.file.tracks[0]?.encoding).toBe("prores");

			const playback = await h.emulator.playback(pid);
			expect(playback).toMatchObject({ mode: "hls", mimeType: "application/vnd.apple.mpegurl" });
			if (playback?.mode !== "hls") throw new Error("expected HLS");
			const text = readFileSync(playback.playlist, "utf8");
			expect(text).toContain("#EXTINF");
			// Chromium's native HLS needs three segments of a playlist that's still growing.
			expect(text.includes("#EXT-X-ENDLIST") || text.split("#EXTINF").length - 1 >= 3).toBe(true);

			const v = token(pid, "v");
			const res = await h.emulator.handleStream(
				new Request(`http://127.0.0.1:4321/_mux/stream/${pid}.m3u8?token=${v}`),
				`/${pid}.m3u8`,
			);
			expect(res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
			const playlist = await res.text();
			const base = `http://127.0.0.1:4321/_mux/stream/${pid}/hls`;
			expect(playlist).toContain(`#EXT-X-MAP:URI="${base}/init.mp4?token=${v}"`);
			expect(playlist).toContain(`${base}/seg_00000.m4s?token=${v}`);
			const segment = await h.emulator.handleStream(
				new Request(`${base}/seg_00000.m4s?token=${v}`),
				`/${pid}/hls/seg_00000.m4s`,
			);
			expect(segment.status).toBe(200);
			expect((await segment.arrayBuffer()).byteLength).toBeGreaterThan(0);
		} finally {
			await h.emulator.close();
		}
	});

	it("remuxes H.264 with PCM audio into HLS, keeping the video", async () => {
		const h = harness(join(root, "pcm"));
		try {
			const created = await h.create("pcm.mov");
			await h.settled(created.id);
			const playback = await h.emulator.playback(created.playback_ids[0]?.id ?? "");
			expect(playback?.mode).toBe("hls");
		} finally {
			await h.emulator.close();
		}
	});

	it("rejects generate-subtitles without whisper, and deletes assets", async () => {
		const h = harness(join(root, "subs"));
		try {
			const created = await h.create("h264.mp4");
			await h.settled(created.id);
			const asset = (await (await h.api("GET", `/assets/${created.id}`)).json()) as {
				data: { tracks: { id: string; type: string }[] };
			};
			// No whisper: no generated track at ingest, and a request is a 400.
			expect(asset.data.tracks.some((t) => t.type === "text")).toBe(false);
			const audio = asset.data.tracks.find((t) => t.type === "audio");
			const res = await h.api("POST", `/assets/${created.id}/tracks/${audio?.id}/generate-subtitles`, {
				generated_subtitles: [{ language_code: "en", name: "English (generated)" }],
			});
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: { type: string } }).error.type).toBe("invalid_parameters");
			expect((await h.api("POST", "/assets/nope/tracks/x/generate-subtitles", {})).status).toBe(404);

			const pid = created.playback_ids[0]?.id ?? "";
			await h.emulator.handleImage(
				new Request(`https://image.mux.com/${pid}/thumbnail.jpg?token=${token(pid, "t")}`),
				`/${pid}/thumbnail.jpg`,
			);
			expect(existsSync(join(root, "subs", "cache", "frames", created.id))).toBe(true);
			expect((await h.api("DELETE", `/assets/${created.id}`)).status).toBe(204);
			expect(existsSync(join(root, "subs", "cache", "frames", created.id))).toBe(false);
			expect((await h.api("GET", `/assets/${created.id}`)).status).toBe(404);
			expect((await h.api("DELETE", `/assets/${created.id}`)).status).toBe(404);
		} finally {
			await h.emulator.close();
		}
	});

	it("keeps assets across restarts and re-probes ones left preparing", async () => {
		const dir = join(root, "restart");
		const first = harness(dir, { minReadyDelayMs: 60_000 });
		const ready = harness(join(root, "restart-ready"));
		const created = await first.create("h264.mp4");
		await first.emulator.close();
		expect(first.webhooks).toHaveLength(0);

		const second = harness(dir);
		try {
			const hook = await second.settled(created.id);
			expect(hook.body.type).toBe("video.asset.ready");
			const asset = (await (await second.api("GET", `/assets/${created.id}`)).json()) as {
				data: { status: string };
			};
			expect(asset.data.status).toBe("ready");
		} finally {
			await second.emulator.close();
		}

		const r = await ready.create("h264.mp4");
		await ready.settled(r.id);
		await ready.emulator.close();
		const reopened = harness(join(root, "restart-ready"));
		try {
			const asset = (await (await reopened.api("GET", `/assets/${r.id}`)).json()) as {
				data: { status: string };
			};
			expect(asset.data.status).toBe("ready");
			// Already acknowledged: no second webhook.
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(reopened.webhooks).toHaveLength(0);
		} finally {
			await reopened.emulator.close();
		}
	});

	it.skipIf(!whisperPath || !whisperModelCached)(
		"transcribes with a cached whisper model",
		async () => {
			const h = harness(join(root, "whisper"), { tools: { ...tools, whisper: whisperPath } });
			try {
				const created = await h.create("h264.mp4");
				await h.settled(created.id);
				const pid = created.playback_ids[0]?.id ?? "";
				type Track = { id: string; type: string; status: string };
				let text: Track | undefined;
				const started = Date.now();
				while (!text && Date.now() - started < 280_000) {
					const asset = (await (await h.api("GET", `/assets/${created.id}`)).json()) as {
						data: { tracks: Track[] };
					};
					text = asset.data.tracks.find((t) => t.type === "text" && t.status !== "preparing");
					if (!text) await new Promise((r) => setTimeout(r, 500));
				}
				if (!text) throw new Error("transcript never finished");
				expect(text.status).toBe("ready");
				const res = await h.emulator.handleStream(
					new Request(`https://stream.mux.com/${pid}/text/${text.id}.vtt?token=${token(pid, "v")}`),
					`/${pid}/text/${text.id}.vtt`,
				);
				expect((await res.text()).startsWith("WEBVTT")).toBe(true);
			} finally {
				await h.emulator.close();
			}
		},
		300_000,
	);
});

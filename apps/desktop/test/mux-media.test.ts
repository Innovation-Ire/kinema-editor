// Pure parts of the Mux emulator: ffprobe parsing, playability, storyboard
// layout/VTT, whisper output, and playback-token verification.
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { tokenKey, verifyPlaybackToken } from "../src/host/mux/jwt.ts";
import {
	decidePlayback,
	type FfprobeJson,
	hlsArgs,
	type ProbeInfo,
	parseProbe,
	storyboardLayout,
	storyboardVtt,
} from "../src/host/mux/media.ts";
import { cuesToVtt, parseWhisperJson } from "../src/host/mux/whisper.ts";

function probe(container: string, video: string | null, audio: string | null): ProbeInfo {
	const json: FfprobeJson = {
		streams: [
			...(video
				? [
						{
							codec_type: "video",
							codec_name: video,
							width: 1920,
							height: 1080,
							avg_frame_rate: "24000/1001",
						},
					]
				: []),
			...(audio ? [{ codec_type: "audio", codec_name: audio, channels: 2, sample_rate: "48000" }] : []),
		],
		format: { format_name: container, duration: "12.5", size: "1000" },
	};
	return parseProbe(json);
}

const MOV = "mov,mp4,m4a,3gp,3g2,mj2";
const MKV = "matroska,webm";

describe("parseProbe", () => {
	it("reads codecs, size, rate and duration, skipping cover art", () => {
		const info = parseProbe({
			streams: [
				{
					codec_type: "video",
					codec_name: "mjpeg",
					width: 600,
					height: 600,
					disposition: { attached_pic: 1 },
				},
				{
					codec_type: "video",
					codec_name: "hevc",
					width: 3840,
					height: 2160,
					avg_frame_rate: "0/0",
					r_frame_rate: "25/1",
					pix_fmt: "yuv422p10le",
					side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }],
				},
				{ codec_type: "audio", codec_name: "pcm_s24le", channels: 2, sample_rate: "48000" },
			],
			format: { format_name: MOV, duration: "3.2", size: "4096" },
		});
		expect(info.video).toMatchObject({
			codec: "hevc",
			width: 3840,
			height: 2160,
			frameRate: 25,
			rotation: 270,
		});
		expect(info.audio).toEqual([{ codec: "pcm_s24le", channels: 2, sampleRate: 48000 }]);
		expect(info.durationSeconds).toBe(3.2);
		expect(info.sizeBytes).toBe(4096);
		expect(info.containerFormat).toBe(MOV);
	});
});

describe("decidePlayback", () => {
	it("plays H.264/HEVC/AV1 in MP4/MOV with web audio directly", () => {
		expect(decidePlayback(probe(MOV, "h264", "aac"))).toEqual({ mode: "direct", mimeType: "video/mp4" });
		expect(decidePlayback(probe(MOV, "hevc", null))).toEqual({ mode: "direct", mimeType: "video/mp4" });
		expect(decidePlayback(probe(MOV, "av1", "opus"))).toEqual({ mode: "direct", mimeType: "video/mp4" });
		expect(decidePlayback(probe(MKV, "vp9", "opus"))).toEqual({ mode: "direct", mimeType: "video/webm" });
	});

	it("keeps the video stream when only the audio or the container is the problem", () => {
		expect(decidePlayback(probe(MOV, "h264", "pcm_s16le"))).toMatchObject({ mode: "hls", video: "copy" });
		expect(decidePlayback(probe(MOV, "hevc", "pcm_s24le"))).toMatchObject({ mode: "hls", video: "copy" });
		expect(decidePlayback(probe(MKV, "h264", "aac"))).toMatchObject({ mode: "hls", video: "copy" });
		expect(decidePlayback(probe("mpegts", "h264", "aac"))).toMatchObject({ mode: "hls", video: "copy" });
	});

	it("transcodes codecs Chromium can't decode", () => {
		expect(decidePlayback(probe(MOV, "prores", "pcm_s24le"))).toMatchObject({
			mode: "hls",
			video: "transcode",
		});
		expect(decidePlayback(probe("mxf", "dnxhd", "pcm_s24le"))).toMatchObject({
			mode: "hls",
			video: "transcode",
		});
		expect(decidePlayback(probe(MOV, "prores", "aac"))).toMatchObject({ mode: "hls", video: "transcode" });
	});
});

describe("hlsArgs", () => {
	it("transcodes with VideoToolbox into a 2 s fMP4 event playlist, capped at 1080 lines", () => {
		const args = hlsArgs({
			input: "/in.mov",
			dir: "/out",
			probe: { ...probe(MOV, "prores", "pcm_s24le") },
			video: "transcode",
			encoder: "videotoolbox",
		}).join(" ");
		expect(args).toContain("-hwaccel videotoolbox");
		expect(args).toContain("-c:v h264_videotoolbox");
		expect(args).toContain("scale=w=-2:h=1080");
		expect(args).toContain("-g 48");
		expect(args).toContain("-hls_time 2 -hls_playlist_type event -hls_segment_type fmp4");
		// 0.5 s segments until 2 s, keyed by forced keyframes, then 2 s ones.
		expect(args).toContain("-hls_init_time 0.5 -hls_time 2");
		expect(args).toContain("-force_key_frames expr:if(lt(t,2),gte(t,n_forced*0.5),gte(t,2*(n_forced-4+1)))");
		expect(args).toContain("-c:a aac");
	});

	it("copies the video stream in copy mode", () => {
		const args = hlsArgs({
			input: "/in.mov",
			dir: "/out",
			probe: probe(MOV, "h264", "pcm_s16le"),
			video: "copy",
			encoder: "videotoolbox",
		}).join(" ");
		expect(args).toContain("-c:v copy");
		expect(args).not.toContain("hwaccel");
		// Cut at the source's keyframes: 0.5 s segments throughout for an intra-only source.
		expect(args).toContain("-hls_init_time 0.5 -hls_time 2");
		expect(args).not.toContain("force_key_frames");
	});
});

describe("storyboard", () => {
	it("lays out about one tile a second, at most 100 in rows of 10, and maps them in VTT", () => {
		const long = storyboardLayout({ ...probe(MOV, "h264", null), durationSeconds: 600 });
		expect(long).toMatchObject({
			count: 100,
			columns: 10,
			rows: 10,
			tileWidth: 256,
			tileHeight: 144,
			interval: 6,
		});
		const short = storyboardLayout({ ...probe(MOV, "h264", null), durationSeconds: 2.5 });
		expect(short).toMatchObject({ count: 2, columns: 2, rows: 1 });
		const vtt = storyboardVtt(long, 600, "https://image.mux.com/p/storyboard.jpg?token=x");
		expect(vtt.startsWith("WEBVTT\n\n00:00:00.000 --> 00:00:06.000\n")).toBe(true);
		expect(vtt).toContain("https://image.mux.com/p/storyboard.jpg?token=x#xywh=0,0,256,144");
		expect(vtt).toContain(
			"00:09:54.000 --> 00:10:00.000\nhttps://image.mux.com/p/storyboard.jpg?token=x#xywh=2304,1296,256,144",
		);
	});
});

describe("whisper output", () => {
	it("turns segments into VTT and keeps the detected language", () => {
		const result = parseWhisperJson({
			language: "en",
			segments: [
				{ start: 0, end: 1.84, text: " Hello there." },
				{ start: 2, end: 3, text: "   " },
				{ start: 3661.5, end: 3662, text: "Later." },
			],
		});
		expect(result.language).toBe("en");
		expect(cuesToVtt(result.cues)).toBe(
			"WEBVTT\n\n00:00:00.000 --> 00:00:01.840\nHello there.\n\n01:01:01.500 --> 01:01:02.000\nLater.\n",
		);
	});
});

// Signed the way apps/worker/mux/tokens.ts does (jose SignJWT, RS256, kid header).
function signToken(
	privateKey: KeyObject,
	kid: string,
	claims: Record<string, unknown>,
	header: Record<string, unknown> = {},
): string {
	const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
	const data = `${enc({ alg: "RS256", kid, typ: "JWT", ...header })}.${enc(claims)}`;
	return `${data}.${sign("sha256", Buffer.from(data), privateKey).toString("base64url")}`;
}

describe("verifyPlaybackToken", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const key = tokenKey({
		kid: "kid1",
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	});
	const exp = Math.floor(Date.now() / 1000) + 600;
	const expected = { aud: "t" as const, playbackId: "pid" };

	it("accepts a valid token and returns its claims", () => {
		const check = verifyPlaybackToken(
			signToken(privateKey, "kid1", { aud: "t", sub: "pid", exp, time: 3 }),
			key,
			expected,
		);
		expect(check).toMatchObject({ ok: true, claims: { time: 3 } });
	});

	it("rejects wrong kid, key, audience, subject, expiry and algorithm", () => {
		const bad = (token: string) => verifyPlaybackToken(token, key, expected);
		expect(bad(signToken(privateKey, "kid2", { aud: "t", sub: "pid", exp }))).toMatchObject({
			reason: "kid",
		});
		expect(bad(signToken(other.privateKey, "kid1", { aud: "t", sub: "pid", exp }))).toMatchObject({
			reason: "signature",
		});
		expect(bad(signToken(privateKey, "kid1", { aud: "v", sub: "pid", exp }))).toMatchObject({
			reason: "audience",
		});
		expect(bad(signToken(privateKey, "kid1", { aud: "t", sub: "x", exp }))).toMatchObject({
			reason: "subject",
		});
		expect(bad(signToken(privateKey, "kid1", { aud: "t", sub: "pid", exp: exp - 1200 }))).toMatchObject({
			reason: "expired",
		});
		expect(bad(signToken(privateKey, "kid1", { aud: "t", sub: "pid", exp }, { alg: "none" }))).toMatchObject({
			reason: "algorithm",
		});
		expect(bad("not-a-token")).toMatchObject({ reason: "malformed" });
		expect(verifyPlaybackToken(null, key, expected)).toMatchObject({ reason: "missing" });
	});
});

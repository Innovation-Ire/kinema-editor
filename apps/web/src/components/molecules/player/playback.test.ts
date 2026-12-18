import { describe, expect, it } from "vitest";
import {
	localThumbnailUrl,
	muxStoryboardUrl,
	muxThumbnailUrl,
	playbackSessionIdentity,
} from "#/lib/queries/videos.ts";
import { playbackSessionSchema } from "#shared/contract.ts";
import { parseStoryboardVtt } from "./storyboard-preview.tsx";

const mux = {
	playbackId: "cloud",
	playbackToken: "play",
	thumbnailToken: "thumb",
	storyboardToken: "story",
	maxResolution: "1080p" as const,
	expiresAt: 1000,
};
const local = {
	provider: "local" as const,
	src: "/api/videos/v/playback?media=1",
	thumbnailUrl: "/api/videos/v/thumbnail",
	contentType: "video/mp4" as const,
	maxResolution: "1080p" as const,
	expiresAt: 1000,
};
describe("local and cloud review playback", () => {
	it("accepts existing token-only Mux responses and discriminated local responses", () => {
		expect(playbackSessionSchema.parse(mux)).toEqual(mux);
		expect(playbackSessionSchema.parse(local)).toEqual(local);
		expect(playbackSessionSchema.parse({ ...mux, provider: "mux" })).toMatchObject({ provider: "mux" });
	});
	it("rejects local cross-origin or non-media URLs", () => {
		for (const src of [
			"https://elsewhere.example/movie.mp4",
			"//elsewhere.example/movie.mp4",
			"/api/\\evil",
			"javascript:alert(1)",
		])
			expect(playbackSessionSchema.safeParse({ ...local, src }).success).toBe(false);
	});
	it("keeps cloud signed thumbnails and storyboards unchanged", () => {
		expect(muxThumbnailUrl(mux)).toBe("https://image.mux.com/cloud/thumbnail.webp?token=thumb");
		expect(muxStoryboardUrl(mux)).toBe("https://image.mux.com/cloud/storyboard.vtt?token=story&format=webp");
	});
	it("uses authenticated relative host URLs for local poster and scrubbing", () => {
		expect(muxThumbnailUrl(local)).toBe(local.thumbnailUrl);
		expect(muxStoryboardUrl(local)).toBe(local.thumbnailUrl);
		expect(localThumbnailUrl(local.thumbnailUrl, 12.34, 320)).toBe(
			"/api/videos/v/thumbnail?time=12.25&width=320",
		);
		expect(() => localThumbnailUrl("https://other.example/api/media", 0)).toThrow();
	});
	it("keeps the local video mounted on refreshed expiry and preserves Mux token identity", () => {
		expect(playbackSessionIdentity(local)).toBe(playbackSessionIdentity({ ...local, expiresAt: 2000 }));
		expect(playbackSessionIdentity(local)).not.toBe(
			playbackSessionIdentity({ ...local, src: "/api/videos/new/playback?media=1" }),
		);
		expect(playbackSessionIdentity(mux)).toBe("play");
	});
	it("preserves cloud storyboard tile parsing", () => {
		expect(
			parseStoryboardVtt(
				"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nthumb.webp#xywh=0,0,160,90",
				"https://image.mux.com/cloud/storyboard.vtt",
			),
		).toEqual([
			{ start: 0, end: 1, url: "https://image.mux.com/cloud/thumb.webp", x: 0, y: 0, w: 160, h: 90 },
		]);
	});
});

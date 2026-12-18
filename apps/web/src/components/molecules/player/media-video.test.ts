import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MediaVideo } from "./media-video.tsx";
import { nativeVideo, type PlayerElement } from "./player-store.ts";

vi.mock("@mux/mux-video/react", () => {
	throw new Error("Local playback must not load the Mux runtime");
});

describe("native local media", () => {
	it("renders a native video without cloud attributes or loading Mux", () => {
		const html = renderToStaticMarkup(
			createElement(MediaVideo, {
				ref: { current: null },
				src: "/api/videos/local/playback?media=1",
				poster: "/api/videos/local/thumbnail",
				playbackToken: "must-not-leak",
				metadata: { video_id: "local" },
				className: "kinema-player",
			}),
		);
		expect(html).toContain("<video");
		expect(html).toContain('src="/api/videos/local/playback?media=1"');
		expect(html).toContain('poster="/api/videos/local/thumbnail"');
		expect(html).toContain('preload="metadata"');
		expect(html).not.toMatch(/mux|must-not-leak|metadata=|https?:/);
	});

	it("does not load cloud playback for a legacy session in the standalone build", async () => {
		vi.stubEnv("KINEMA_EDITOR_STANDALONE", "true");
		vi.resetModules();
		try {
			const { MediaVideo: StandaloneVideo } = await import("./media-video.tsx");
			const html = renderToStaticMarkup(
				createElement(StandaloneVideo, {
					ref: { current: null },
					playbackId: "cloud-only",
				}),
			);
			expect(html).toContain("Import the original media locally");
			expect(html).not.toMatch(/mux|cloud-only|https?:/);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("uses the native video for captions and picture in picture in either provider", () => {
		const native = { tagName: "VIDEO" } as HTMLVideoElement;
		expect(nativeVideo(native)).toBe(native);
		expect(nativeVideo({ nativeEl: native } as PlayerElement)).toBe(native);
	});
});

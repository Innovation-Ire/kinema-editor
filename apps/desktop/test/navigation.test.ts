import { describe, expect, it } from "vitest";
import { cronMatches } from "../src/host/env.ts";
import { parseJsonc } from "../src/host/jsonc.ts";
import {
	canNavigateInWindow,
	findDeepLink,
	isSafeExternalUrl,
	parseDeepLink,
} from "../src/main/navigation.ts";
import { parseWindowState } from "../src/main/window-state.ts";

describe("navigation lock", () => {
	it("keeps the window on Kinema and its Access sign-in", () => {
		expect(canNavigateInWindow("https://kinema.example.com/t/acme/v/abc")).toBe(true);
		expect(canNavigateInWindow("https://kinema-api.example.com/docs")).toBe(true);
		expect(
			canNavigateInWindow("https://example.cloudflareaccess.com/cdn-cgi/access/login/kinema.example.com"),
		).toBe(true);
		for (const url of [
			"https://accounts.google.com/o/oauth2",
			"http://kinema.example.com/",
			"https://kinema.example.com:8443/",
			"file:///etc/hosts",
			"javascript:alert(1)",
		]) {
			expect(canNavigateInWindow(url), url).toBe(false);
		}
	});

	it("hands only https and mailto to the browser", () => {
		expect(isSafeExternalUrl("https://example.com/x")).toBe(true);
		expect(isSafeExternalUrl("mailto:a@b.c")).toBe(true);
		for (const url of [
			"file:///Applications/Calculator.app",
			"smb://x/y",
			"http://example.com",
			"https://u:p@example.com",
			"nope",
		]) {
			expect(isSafeExternalUrl(url), url).toBe(false);
		}
	});
});

describe("deep links", () => {
	it("parses open and video links", () => {
		expect(parseDeepLink("kinema://open?path=%2FUsers%2Fme%2Fproj%2Foutput%2Ffinal_3.mp4")).toEqual({
			kind: "open",
			path: "/Users/me/proj/output/final_3.mp4",
		});
		expect(parseDeepLink("kinema://video/vid_123")).toEqual({ kind: "video", videoId: "vid_123" });
		expect(parseDeepLink("kinema://video/5f6785c2-2c26-4b13-a0c1-fb64db6a8786/")).toEqual({
			kind: "video",
			videoId: "5f6785c2-2c26-4b13-a0c1-fb64db6a8786",
		});
	});

	it("rejects anything else", () => {
		for (const link of [
			"kinema://open?path=relative/x.mp4",
			"kinema://open",
			"kinema://video/a/b",
			"kinema://video/a%20b",
			"kinema://video/a%2Fb",
			"kinema://evil/x",
			"https://kinema.example.com",
			`kinema://open?path=/${"a".repeat(5000)}`,
		]) {
			expect(parseDeepLink(link), link).toBeNull();
		}
		expect(findDeepLink(["/Applications/Kinema.app", "--x", "kinema://video/abc"])).toBe(
			"kinema://video/abc",
		);
		expect(findDeepLink(["/Applications/Kinema.app"])).toBeNull();
	});
});

describe("small parsers", () => {
	it("window state keeps sane bounds and local paths only", () => {
		expect(
			parseWindowState({
				bounds: { x: 0, y: 0, width: 1200, height: 800 },
				maximized: true,
				path: "/t/acme",
			}),
		).toEqual({
			bounds: { x: 0, y: 0, width: 1200, height: 800 },
			maximized: true,
			fullscreen: false,
			path: "/t/acme",
		});
		expect(parseWindowState({ bounds: { x: 0, y: 0, width: 10, height: 10 } })).toBeNull();
		expect(
			parseWindowState({ bounds: { x: 0, y: 0, width: 1200, height: 800 }, path: "//evil.example" })?.path,
		).toBeUndefined();
	});

	it("parses wrangler.jsonc comments and trailing commas outside strings", () => {
		expect(parseJsonc('{\n // c\n "a": "http://x//y", /* b */ "b": [1, 2,],\n}')).toEqual({
			a: "http://x//y",
			b: [1, 2],
		});
		expect(parseJsonc('{"s": "a,}"}')).toEqual({ s: "a,}" });
	});

	it("matches the Worker's cron triggers", () => {
		const at = (iso: string) => new Date(iso);
		expect(cronMatches("*/5 * * * *", at("2026-12-10T10:05:00Z"))).toBe(true);
		expect(cronMatches("*/5 * * * *", at("2026-12-10T10:06:00Z"))).toBe(false);
		expect(cronMatches("0 * * * *", at("2026-12-10T10:00:00Z"))).toBe(true);
		expect(cronMatches("0 * * * *", at("2026-12-10T10:30:00Z"))).toBe(false);
		expect(cronMatches("30 2 * * 1-5", at("2026-12-10T02:30:00Z"))).toBe(true);
		expect(cronMatches("bad", at("2026-12-10T02:30:00Z"))).toBe(false);
	});
});

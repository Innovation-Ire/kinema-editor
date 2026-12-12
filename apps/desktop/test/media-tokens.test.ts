import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaTokenError, MediaTokens } from "../src/main/media-tokens.ts";

describe("media capability tokens", () => {
	let dir: string;
	let a: string;
	let b: string;
	let outside: string;
	let tokens: MediaTokens;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "kinema-tokens-")));
		a = join(dir, "a");
		b = join(dir, "b");
		outside = join(dir, "outside");
		for (const d of [a, b, outside, join(a, "output"), join(a, "hls")]) mkdirSync(d, { recursive: true });
		writeFileSync(join(a, "output", "final_1.mp4"), "aaaa");
		writeFileSync(join(a, "hls", "index.m3u8"), "#EXTM3U");
		writeFileSync(join(a, "hls", "seg_00000.m4s"), "seg");
		writeFileSync(join(b, "clip.mov"), "bbbb");
		writeFileSync(join(outside, "secret.txt"), "nope");
		symlinkSync(join(outside, "secret.txt"), join(a, "output", "escape.mp4"));
		tokens = new MediaTokens();
		tokens.addWorkspace("ws_a", a);
		tokens.addWorkspace("ws_b", b);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("issues unguessable tokens that resolve to exactly the file", () => {
		const t1 = tokens.issue(join(a, "output", "final_1.mp4"));
		const t2 = tokens.issue(join(a, "output", "final_1.mp4"));
		expect(t1).toMatch(/^[\w-]{43}$/);
		expect(t1).not.toBe(t2);
		expect(tokens.resolve(t1)).toBe(join(a, "output", "final_1.mp4"));
		expect(tokens.resolve(t1, "other.mp4")).toBeNull();
	});

	it("refuses unknown tokens", () => {
		expect(tokens.resolve("not-a-token")).toBeNull();
		expect(tokens.resolve("")).toBeNull();
	});

	it("refuses paths outside every workspace, relative paths and symlink escapes", () => {
		expect(() => tokens.issue(join(outside, "secret.txt"))).toThrow(MediaTokenError);
		expect(() => tokens.issue("output/final_1.mp4")).toThrow(/absolute/);
		expect(() => tokens.issue(join(a, "output", "..", "..", "outside", "secret.txt"))).toThrow(/outside/);
		expect(() => tokens.issue(join(a, "output", "escape.mp4"))).toThrow(/outside/);
		expect(() => tokens.issue(join(a, "output", "missing.mp4"))).toThrow(/no such file/);
	});

	it("refuses a path in another workspace when one is named", () => {
		expect(() => tokens.issue(join(b, "clip.mov"), { workspaceId: "ws_a" })).toThrow(/outside/);
		expect(tokens.resolve(tokens.issue(join(b, "clip.mov"), { workspaceId: "ws_b" }))).toBe(
			join(b, "clip.mov"),
		);
		expect(() => tokens.issue(join(a, "output", "final_1.mp4"), { workspaceId: "ws_nope" })).toThrow();
	});

	it("directory tokens serve direct children only", () => {
		const t = tokens.issue(join(a, "hls"), { directory: true });
		expect(tokens.resolve(t, "index.m3u8")).toBe(join(a, "hls", "index.m3u8"));
		expect(tokens.resolve(t, "seg_00000.m4s")).toBe(join(a, "hls", "seg_00000.m4s"));
		expect(tokens.resolve(t)).toBeNull();
		expect(tokens.resolve(t, "..")).toBeNull();
		expect(tokens.resolve(t, "../output/final_1.mp4")).toBeNull();
		expect(() => tokens.issue(join(a, "hls"))).toThrow(/not a file/);
	});

	it("revokes every token when its workspace closes", () => {
		const ta = tokens.issue(join(a, "output", "final_1.mp4"));
		const tb = tokens.issue(join(b, "clip.mov"));
		expect(tokens.removeWorkspace("ws_a")).toBe(1);
		expect(tokens.resolve(ta)).toBeNull();
		expect(tokens.resolve(tb)).toBe(join(b, "clip.mov"));
		expect(() => tokens.issue(join(a, "output", "final_1.mp4"))).toThrow(/outside/);
		expect(tokens.revoke(tb)).toBe(true);
		expect(tokens.resolve(tb)).toBeNull();
	});

	it("re-checks at read time: a file swapped for a symlink out is refused", () => {
		const target = join(a, "output", "final_1.mp4");
		const t = tokens.issue(target);
		rmSync(target);
		symlinkSync(join(outside, "secret.txt"), target);
		expect(tokens.resolve(t)).toBeNull();
	});

	it("serves host media roots", () => {
		const root = join(dir, "data", "mux");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "x.mp4"), "x");
		expect(() => tokens.issue(join(root, "x.mp4"))).toThrow();
		tokens.addMediaRoot(root);
		expect(tokens.resolve(tokens.issue(join(root, "x.mp4")))).toBe(join(root, "x.mp4"));
	});
});

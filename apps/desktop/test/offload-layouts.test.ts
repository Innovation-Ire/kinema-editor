import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clipKey,
	defaultCardName,
	isInsidePath,
	listCardFiles,
	SONY_XAVC,
	sanitizeCardName,
	scanCard,
} from "../src/main/offload/layouts.ts";
import { makeSonyCard, tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
const temp = () => {
	const d = tempDir();
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("card layouts", () => {
	it("recognises a Sony XAVC card and lists its clips with their sidecars", async () => {
		const card = temp();
		makeSonyCard(card, { clips: 2 });
		const scan = await scanCard(card);
		expect(scan?.layout).toEqual({ id: "sony-xavc", name: "Sony XAVC" });
		expect(scan?.clips.map((c) => [c.relPath, c.sidecars])).toEqual([
			["PRIVATE/M4ROOT/CLIP/C0001.MP4", ["PRIVATE/M4ROOT/CLIP/C0001M01.XML"]],
			["PRIVATE/M4ROOT/CLIP/C0002.MP4", ["PRIVATE/M4ROOT/CLIP/C0002M01.XML"]],
		]);
		expect(scan?.clips[0]?.sizeBytes).toBe(300_001);
	});

	it("recognises a CFexpress Type A card, which keeps M4ROOT at the card root", async () => {
		const card = temp();
		makeSonyCard(card, { clips: 2, cfexpress: true });
		const scan = await scanCard(card);
		expect(scan?.layout).toEqual({ id: "sony-xavc", name: "Sony XAVC" });
		expect(scan?.clips.map((c) => [c.relPath, c.sidecars])).toEqual([
			["M4ROOT/CLIP/C0001.MP4", ["M4ROOT/CLIP/C0001M01.XML"]],
			["M4ROOT/CLIP/C0002.MP4", ["M4ROOT/CLIP/C0002M01.XML"]],
		]);
	});

	it("copies everything on the card except what macOS writes onto volumes", async () => {
		const card = temp();
		makeSonyCard(card, { clips: 1 });
		const files = (await listCardFiles(card)).map((f) => f.relPath);
		expect(files).toEqual([
			"PRIVATE/M4ROOT/CLIP/C0001.MP4",
			"PRIVATE/M4ROOT/CLIP/C0001M01.XML",
			"PRIVATE/M4ROOT/MEDIAPRO.XML",
			"PRIVATE/M4ROOT/STATUS.BIN",
			"PRIVATE/M4ROOT/THMBNL/C0001T01.JPG",
		]);
	});

	it("ignores folders that aren't Sony cards", async () => {
		const plain = temp();
		writeFileSync(join(plain, "notes.txt"), "hi");
		expect(await scanCard(plain)).toBeNull();

		// Clips without M01.XML sidecars are not an XAVC card.
		const bare = temp();
		mkdirSync(join(bare, "PRIVATE/M4ROOT/CLIP"), { recursive: true });
		writeFileSync(join(bare, "PRIVATE/M4ROOT/CLIP/C0001.MP4"), "x");
		expect(await SONY_XAVC.matches(bare)).toBe(false);
		expect(await scanCard(bare)).toBeNull();

		// A formatted card with no clips has nothing to offload.
		const empty = temp();
		mkdirSync(join(empty, "PRIVATE/M4ROOT/CLIP"), { recursive: true });
		expect(await scanCard(empty)).toBeNull();
	});

	it("takes other layouts (pluggable)", async () => {
		const card = temp();
		mkdirSync(join(card, "DCIM"), { recursive: true });
		writeFileSync(join(card, "DCIM", "A001.MOV"), "x");
		const scan = await scanCard(card, [
			{
				id: "test-cam",
				name: "Test cam",
				matches: async (root) => (await listCardFiles(root)).some((f) => f.relPath.startsWith("DCIM/")),
				clips: (files) =>
					files.filter((f) => f.relPath.endsWith(".MOV")).map((f) => ({ ...f, sidecars: [] })),
			},
		]);
		expect(scan?.layout.id).toBe("test-cam");
		expect(scan?.clips).toHaveLength(1);
	});

	it("names cards and keeps names safe as one folder", () => {
		expect(defaultCardName("A042", new Date(2026, 11, 10))).toBe("A042_2026-12-10");
		expect(sanitizeCardName("../a/b:c")).toBe("_a_b_c");
		expect(sanitizeCardName("  .hidden")).toBe("hidden");
		expect(sanitizeCardName("x".repeat(300))).toHaveLength(100);
		expect(isInsidePath("/Volumes/A042", "/Volumes/A042/x")).toBe(true);
		expect(isInsidePath("/Volumes/A042", "/Volumes/A0421")).toBe(false);
		expect(clipKey("A042", { relPath: "a", sizeBytes: 1, mtimeMs: 2 })).toBe("A042\u0000a\u00001\u00002");
	});
});

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	installDefaultLut,
	isDone,
	listStates,
	loadConfig,
	loadState,
	lutsDir,
	rolesToUpload,
	saveConfig,
	saveState,
	stateIdFor,
	type UploadState,
} from "./state.ts";

function makeState(overrides: Partial<UploadState> = {}): UploadState {
	return {
		version: 1,
		id: "abc",
		server: "http://localhost:5296",
		projectId: "p1",
		kind: "raw",
		title: "C0040",
		resolutionTier: "1080p",
		versionOf: null,
		videoId: null,
		source: { path: "/Videos/C0040.MP4", sizeBytes: 100, mtimeMs: 1 },
		withProxy: true,
		lut: null,
		uploads: {},
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

const done = (path: string) => ({
	path,
	filename: "f",
	contentType: "video/mp4",
	sizeBytes: 10,
	mtimeMs: 1,
	key: "k",
	uploadId: "u",
	partSizeBytes: 10,
	partCount: 1,
	etags: { "1": '"e"' },
	completed: true,
});

beforeEach(() => {
	process.env.KINEMA_HOME = mkdtempSync(join(tmpdir(), "kinema-state-"));
});

describe("state files", () => {
	test("round-trips config and upload state", () => {
		expect(loadConfig()).toEqual({});
		saveConfig({ server: "https://kinema.example.com" });
		expect(loadConfig()).toEqual({ server: "https://kinema.example.com" });

		expect(loadState("abc")).toBeNull();
		const state = makeState();
		saveState(state);
		expect(loadState("abc")).toEqual(state);
		saveState(makeState({ id: "def", createdAt: 0 }));
		expect(listStates().map((s) => s.id)).toEqual(["def", "abc"]);
	});

	test("ids are stable per path, size and mtime", () => {
		const a = stateIdFor("/Videos/C0040.MP4", 6_308_972_844, 1);
		expect(stateIdFor("/Videos/C0040.MP4", 6_308_972_844, 1)).toBe(a);
		expect(stateIdFor("/Videos/C0040.MP4", 6_308_972_844, 2)).not.toBe(a);
		expect(stateIdFor("/Videos/C0041.MP4", 6_308_972_844, 1)).not.toBe(a);
	});

	test("review copy is uploaded before the original, and done means both", () => {
		const state = makeState();
		expect(rolesToUpload(state)).toEqual(["proxy", "source"]);
		expect(isDone(state)).toBe(false);
		state.videoId = "v1";
		state.uploads.proxy = done("/cache/p.mp4");
		expect(rolesToUpload(state)).toEqual(["source"]);
		state.uploads.source = done("/Videos/C0040.MP4");
		expect(isDone(state)).toBe(true);

		const noProxy = makeState({ withProxy: false, videoId: "v2" });
		expect(rolesToUpload(noProxy)).toEqual(["source"]);
		noProxy.uploads.source = done("/Videos/C0040.MP4");
		expect(isDone(noProxy)).toBe(true);
	});
});

describe("default LUT", () => {
	const cube = "# s709 LUT\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";

	test("kinema lut set copies the cube into ~/.kinema/luts/ and records it, keeping the server", () => {
		saveConfig({ server: "https://kinema.example.com" });
		const dir = mkdtempSync(join(tmpdir(), "kinema-lut-"));
		const from = join(dir, "SL3SG3Ctos709.cube");
		writeFileSync(from, cube);
		const installed = installDefaultLut(from);
		expect(installed).toBe(join(lutsDir(), "SL3SG3Ctos709.cube"));
		expect(readFileSync(installed, "utf8")).toBe(cube);
		expect(loadConfig()).toEqual({ server: "https://kinema.example.com", lut: installed });
		// Setting the installed copy again is a no-op copy.
		expect(installDefaultLut(installed)).toBe(installed);
		// Setting another keeps the first in ~/.kinema/luts/.
		const other = join(dir, "SL3SG3tos709.cube");
		writeFileSync(other, cube);
		const second = installDefaultLut(other);
		expect(loadConfig().lut).toBe(second);
		expect(existsSync(installed)).toBe(true);
	});

	test("rejects missing files, other extensions and non-3D cubes", () => {
		const dir = mkdtempSync(join(tmpdir(), "kinema-lut-"));
		expect(() => installDefaultLut(join(dir, "nope.cube"))).toThrow("LUT not found");
		writeFileSync(join(dir, "a.3dl"), cube);
		expect(() => installDefaultLut(join(dir, "a.3dl"))).toThrow(".cube");
		writeFileSync(join(dir, "b.cube"), "LUT_1D_SIZE 4\n");
		expect(() => installDefaultLut(join(dir, "b.cube"))).toThrow("LUT_3D_SIZE");
		expect(loadConfig().lut).toBeUndefined();
	});
});

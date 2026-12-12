import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_NAMING_PATTERN,
	defaultWorkspaceConfig,
	loadWorkspaceConfig,
	parseWorkspaceConfig,
	type WorkspaceConfig,
} from "../src/host/watcher/config.ts";
import {
	classify,
	contentTypeFor,
	globToRegExp,
	isIgnored,
	parseCutName,
	variantLabel,
} from "../src/host/watcher/rules.ts";

const config = defaultWorkspaceConfig();

describe("classify: cuts", () => {
	const cases: [string, { stack: string; version: number; variant: string | null; title: string }][] = [
		["output/final_1.mp4", { stack: "final", version: 1, variant: null, title: "final_1" }],
		["output/final_3.mp4", { stack: "final", version: 3, variant: null, title: "final_3" }],
		["output/final_12.mov", { stack: "final", version: 12, variant: null, title: "final_12" }],
		[
			"output/final_3_steel_blue.mov",
			{ stack: "final", version: 3, variant: "Steel blue", title: "final_3_steel_blue" },
		],
		["output/final_3_warm.mp4", { stack: "final", version: 3, variant: "Warm", title: "final_3_warm" }],
		["output/final_3_4k.mp4", { stack: "final", version: 3, variant: "4k", title: "final_3_4k" }],
		["output/final_3_LUT_A.mp4", { stack: "final", version: 3, variant: "LUT A", title: "final_3_LUT_A" }],
		["output/teaser_v2.mp4", { stack: "teaser", version: 2, variant: null, title: "teaser_v2" }],
		["output/teaser-V7.mp4", { stack: "teaser", version: 7, variant: null, title: "teaser-V7" }],
		[
			"output/Launch film v10.mov",
			{ stack: "Launch film", version: 10, variant: null, title: "Launch film v10" },
		],
		["output/trailer.mp4", { stack: "trailer", version: 1, variant: null, title: "trailer" }],
		["output/2024-06-01.mp4", { stack: "2024-06-01", version: 1, variant: null, title: "2024-06-01" }],
		[
			"output/cut_2024_final_3.mp4",
			{ stack: "cut_2024_final", version: 3, variant: null, title: "cut_2024_final_3" },
		],
		["output/A001_C003_2.mov", { stack: "A001_C003", version: 2, variant: null, title: "A001_C003_2" }],
		["output/A001_C003.mov", { stack: "A001_C003", version: 1, variant: null, title: "A001_C003" }],
		["output/final.3.mp4", { stack: "final", version: 3, variant: null, title: "final.3" }],
		["output/FINAL_3.MP4", { stack: "FINAL", version: 3, variant: null, title: "FINAL_3" }],
		["output/teasers/final_2.mp4", { stack: "teasers/final", version: 2, variant: null, title: "final_2" }],
		[
			"output/a/b/final_2_warm.mp4",
			{ stack: "a/b/final", version: 2, variant: "Warm", title: "final_2_warm" },
		],
		["output/clip2.mp4", { stack: "clip2", version: 1, variant: null, title: "clip2" }],
	];
	for (const [path, expected] of cases) {
		it(path, () => {
			expect(classify(path, config)).toEqual({ kind: "cut", folder: "output", ...expected });
		});
	}
});

describe("classify: raw clips and skipped files", () => {
	it("raw clips are single videos with no stack", () => {
		expect(classify("raws/A001_C014.MP4", config)).toEqual({
			kind: "raw",
			folder: "raws",
			stack: null,
			version: null,
			variant: null,
			title: "A001_C014",
		});
		expect(classify("raws/day1/final_3.mov", config)).toMatchObject({
			kind: "raw",
			stack: null,
			version: null,
		});
	});

	it.each([
		["output/final_3.mp4.part", "partial download"],
		["output/final_3.mp4.crdownload", "Chrome partial download"],
		["output/final_3.tmp", "temp"],
		["output/.final_3.mp4", "hidden file"],
		["output/._final_3.mp4", "AppleDouble"],
		["output/.cache/final_3.mp4", "hidden folder"],
		["cinescratch/test.mp4", "render scratch"],
		[".kinema/x.mp4", "Kinema's own folder"],
		["output/notes.txt", "not a video"],
		["output/render.ts", "TypeScript, not MPEG-TS"],
		["final_3.mp4", "outside every configured folder"],
		["other/final_3.mp4", "outside every configured folder"],
		["output", "a folder name"],
	])("skips %s (%s)", (path) => {
		expect(classify(path, config)).toBeNull();
	});

	it("extensions are case-insensitive", () => {
		expect(classify("raws/C0001.MXF", config)?.kind).toBe("raw");
		expect(classify("output/final_1.MoV", config)?.kind).toBe("cut");
	});
});

describe("classify: overrides", () => {
	const custom = (patch: Partial<WorkspaceConfig>): WorkspaceConfig => ({
		...defaultWorkspaceConfig(),
		...patch,
	});

	it("variantNames override the humanised label", () => {
		const c = custom({
			naming: { ...config.naming, variantNames: { steel_blue: "Steel (Blue LUT)", warm: "Warm grade" } },
		});
		expect(classify("output/final_3_steel_blue.mp4", c)?.variant).toBe("Steel (Blue LUT)");
		expect(classify("output/final_3_WARM.mp4", c)?.variant).toBe("Warm grade");
		expect(classify("output/final_3_cool.mp4", c)?.variant).toBe("Cool");
	});

	it("a custom pattern can use any of the groups", () => {
		const c = custom({ naming: { ...config.naming, pattern: "^(?<stack>[a-z]+)-r(?<version>\\d+)$" } });
		expect(classify("output/promo-r4.mp4", c)).toMatchObject({ stack: "promo", version: 4, variant: null });
		expect(classify("output/final_3.mp4", c)).toMatchObject({ stack: "final_3", version: 1 });
		const noVersion = custom({ naming: { ...config.naming, pattern: "^(?<stack>.+)__(?<variant>.+)$" } });
		expect(classify("output/promo__vertical.mp4", noVersion)).toMatchObject({
			stack: "promo",
			version: 1,
			variant: "Vertical",
		});
	});

	it("custom folders, nested folders and the workspace root", () => {
		const c = custom({
			folders: [
				{ path: "renders", kind: "cut" },
				{ path: "renders/plates", kind: "raw" },
			],
		});
		expect(classify("renders/final_2.mp4", c)).toMatchObject({ kind: "cut", folder: "renders" });
		expect(classify("renders/plates/p1.mov", c)).toMatchObject({ kind: "raw", folder: "renders/plates" });
		expect(classify("output/final_2.mp4", c)).toBeNull();
		const rootCuts = custom({ folders: [{ path: "", kind: "cut" }] });
		expect(classify("final_2.mp4", rootCuts)).toMatchObject({ kind: "cut", folder: "", stack: "final" });
		expect(classify("x/final_2.mp4", rootCuts)).toMatchObject({ stack: "x/final" });
	});

	it("custom ignore patterns and extensions", () => {
		const c = custom({ ignore: ["output/old/**", "*_proxy.mp4"], extensions: ["mp4"] });
		expect(classify("output/old/final_1.mp4", c)).toBeNull();
		expect(classify("output/final_1_proxy.mp4", c)).toBeNull();
		expect(classify("output/final_1.mov", c)).toBeNull();
		expect(classify("output/.hidden.mp4", c)?.kind).toBe("cut");
	});
});

describe("naming helpers", () => {
	it("variantLabel humanises suffixes", () => {
		expect(variantLabel("steel_blue")).toBe("Steel blue");
		expect(variantLabel("warm")).toBe("Warm");
		expect(variantLabel("high-contrast.v2")).toBe("High contrast v2");
		expect(variantLabel("LUT_A")).toBe("LUT A");
		expect(variantLabel("x".repeat(80))).toHaveLength(60);
		expect(variantLabel("steel_blue", { steel_blue: "Steel" })).toBe("Steel");
	});

	it("parseCutName falls back to the default pattern when a custom one doesn't compile", () => {
		expect(parseCutName("final_3", "(")).toEqual({ stack: "final", version: 3, variant: null });
		expect(parseCutName("final_3_warm", DEFAULT_NAMING_PATTERN)).toEqual({
			stack: "final",
			version: 3,
			variant: "warm",
		});
	});

	it("globs", () => {
		expect(globToRegExp("*.part").test("a/b/c.part")).toBe(true);
		expect(globToRegExp("cinescratch/**").test("cinescratch")).toBe(true);
		expect(globToRegExp("cinescratch/**").test("cinescratch/a/b.mp4")).toBe(true);
		expect(globToRegExp("cinescratch/**").test("output/cinescratch/a.mp4")).toBe(false);
		expect(globToRegExp("**/.*").test(".git")).toBe(true);
		expect(globToRegExp("**/.*").test("a/.DS_Store")).toBe(true);
		expect(globToRegExp("a/?.mp4").test("a/1.mp4")).toBe(true);
		expect(globToRegExp("a/?.mp4").test("a/12.mp4")).toBe(false);
		expect(isIgnored("output/.tmp/x.mp4", ["**/.*"])).toBe(true);
		expect(isIgnored("output/x.mp4", ["**/.*"])).toBe(false);
	});

	it("contentTypeFor", () => {
		expect(contentTypeFor("a/final_1.mov")).toBe("video/quicktime");
		expect(contentTypeFor("a/final_1.MP4")).toBe("video/mp4");
		expect(contentTypeFor("a/clip.xyz")).toBe("application/octet-stream");
	});
});

describe("workspace config", () => {
	const dirs: string[] = [];
	const tempDir = async () => {
		const dir = await mkdtemp(join(tmpdir(), "kinema-config-"));
		dirs.push(dir);
		return dir;
	};
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
	});

	it("creates the defaults when absent, and reads them back", async () => {
		const root = await tempDir();
		const first = await loadWorkspaceConfig(root);
		expect(first).toMatchObject({
			created: true,
			error: null,
			path: join(root, ".kinema", "workspace.json"),
		});
		expect(first.config).toEqual(defaultWorkspaceConfig());
		const text = await readFile(first.path, "utf8");
		expect(text).toContain('\n\t"version": 1');
		expect(JSON.parse(text)).toEqual(defaultWorkspaceConfig());
		expect(await readdir(join(root, ".kinema"))).toEqual(["workspace.json"]);
		const second = await loadWorkspaceConfig(root);
		expect(second).toMatchObject({ created: false, error: null });
		expect(second.config).toEqual(first.config);
	});

	it("partial files take defaults for missing keys", async () => {
		const root = await tempDir();
		await loadWorkspaceConfig(root);
		const path = join(root, ".kinema", "workspace.json");
		await writeFile(
			path,
			JSON.stringify({
				folders: [{ path: "./renders/", kind: "cut", name: "Renders" }],
				naming: { unlabelledVariant: "Main" },
			}),
		);
		const loaded = await loadWorkspaceConfig(root);
		expect(loaded.error).toBeNull();
		expect(loaded.config.folders).toEqual([{ path: "renders", kind: "cut", name: "Renders" }]);
		expect(loaded.config.naming.unlabelledVariant).toBe("Main");
		expect(loaded.config.naming.pattern).toBe(DEFAULT_NAMING_PATTERN);
		expect(loaded.config.stabilityMs).toBe(2000);
	});

	it("never overwrites an invalid file", async () => {
		const root = await tempDir();
		await loadWorkspaceConfig(root);
		const path = join(root, ".kinema", "workspace.json");
		for (const bad of ["{ not json", JSON.stringify({ naming: { pattern: "(" } }), "[]"]) {
			await writeFile(path, bad);
			const loaded = await loadWorkspaceConfig(root);
			expect(loaded.created).toBe(false);
			expect(loaded.error).toBeTruthy();
			expect(loaded.config).toEqual(defaultWorkspaceConfig());
			expect(await readFile(path, "utf8")).toBe(bad);
		}
	});

	it("does not create a workspace folder that doesn't exist", async () => {
		const root = join(await tempDir(), "gone");
		const loaded = await loadWorkspaceConfig(root);
		expect(loaded.error).toBeTruthy();
		await expect(readdir(root)).rejects.toThrow();
	});

	it("validates each field", () => {
		const bad: unknown[] = [
			{ version: 2 },
			{ folders: "raws" },
			{ folders: [{ path: "../x", kind: "raw" }] },
			{ folders: [{ path: "/abs", kind: "raw" }] },
			{ folders: [{ path: "x", kind: "both" }] },
			{
				folders: [
					{ path: "x", kind: "raw" },
					{ path: "x/", kind: "cut" },
				],
			},
			{ extensions: [1] },
			{ ignore: "*.tmp" },
			{ naming: { variantNames: { a: 1 } } },
			{ naming: { unlabelledVariant: "" } },
			{ stabilityMs: -1 },
		];
		for (const value of bad) expect(parseWorkspaceConfig(value)).toHaveProperty("error");
		expect(parseWorkspaceConfig({ extensions: [".MP4", "mov"] })).toMatchObject({
			config: { extensions: ["mp4", "mov"] },
		});
		expect(parseWorkspaceConfig({})).toEqual({ config: defaultWorkspaceConfig() });
	});
});
